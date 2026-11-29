//! Who a port the agent listens on admits, decided per connection. Only this user's processes: the
//! kernel's own record of who owns the connecting socket. And on a port that reaches a server
//! directly, no browser page of another site or of a name rebound to loopback, which the
//! connection's first bytes tell, as a browser speaks only HTTP or TLS.

use std::io;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::task::{Context, Poll};

use merkur_tunnel::client::Local;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};

/// Resource bound: an HTTP request's head, which a browser's request names its site and host in.
pub(super) const HEAD_MAX_BYTES: usize = 16 * 1024;
/// Resource bound: a TLS ClientHello, which names the host the browser asks for. A post-quantum
/// key share makes one a few KiB.
const HELLO_MAX_BYTES: usize = 64 * 1024;

/// Whether the process at the other end of `stream`, a connection to a loopback port the agent
/// listens on, is this user's. A connection the lookup cannot place is not. The lookup blocks, on
/// macOS for a read of the kernel's whole socket list, so it runs apart from the reactor.
pub(super) async fn ours(stream: &TcpStream) -> bool {
    let (Ok(local), Ok(peer)) = (stream.local_addr(), stream.peer_addr()) else {
        return false;
    };
    tokio::task::spawn_blocking(move || owner(local, peer))
        .await
        .is_ok_and(|owner| owner.is_ok_and(|owner| owner == rustix::process::geteuid().as_raw()))
}

/// The owner of the socket connected from `peer` to `local`, both on this machine, as
/// `NETLINK_SOCK_DIAG` reports it: one exact lookup of the connecting socket by its addresses.
#[cfg(target_os = "linux")]
fn owner(local: SocketAddr, peer: SocketAddr) -> io::Result<u32> {
    use rustix::net::{AddressFamily, RecvFlags, SendFlags, SocketFlags, SocketType, netlink};
    /// Wire facts: `SOCK_DIAG_BY_FAMILY`, `NLM_F_REQUEST`, `NLMSG_ERROR`, `INET_DIAG_NOCOOKIE`,
    /// and where `inet_diag_msg` keeps `idiag_uid` after its `nlmsghdr`.
    const SOCK_DIAG_BY_FAMILY: u16 = 20;
    const NLM_F_REQUEST: u16 = 1;
    const NLMSG_ERROR: u16 = 2;
    const NO_COOKIE: [u8; 8] = [0xff; 8];
    const UID_AT: usize = 16 + 4 + 48 + 12;
    let socket = rustix::net::socket_with(
        AddressFamily::NETLINK,
        SocketType::DGRAM,
        SocketFlags::CLOEXEC,
        Some(netlink::SOCK_DIAG),
    )?;
    let family = match peer {
        SocketAddr::V4(_) => libc::AF_INET,
        SocketAddr::V6(_) => libc::AF_INET6,
    };
    let address = |address: IpAddr| match address {
        IpAddr::V4(address) => {
            let mut bytes = [0; 16];
            bytes[..4].copy_from_slice(&address.octets());
            bytes
        }
        IpAddr::V6(address) => address.octets(),
    };
    // The connecting socket's own end is `peer`, its far end `local`.
    let mut request = Vec::with_capacity(72);
    request.extend_from_slice(&72u32.to_ne_bytes());
    request.extend_from_slice(&SOCK_DIAG_BY_FAMILY.to_ne_bytes());
    request.extend_from_slice(&NLM_F_REQUEST.to_ne_bytes());
    request.extend_from_slice(&[0; 8]);
    request.extend_from_slice(&[
        u8::try_from(family).unwrap_or(0),
        u8::try_from(libc::IPPROTO_TCP).unwrap_or(0),
        0,
        0,
    ]);
    request.extend_from_slice(&u32::MAX.to_ne_bytes());
    request.extend_from_slice(&peer.port().to_be_bytes());
    request.extend_from_slice(&local.port().to_be_bytes());
    request.extend_from_slice(&address(peer.ip()));
    request.extend_from_slice(&address(local.ip()));
    request.extend_from_slice(&[0; 4]);
    request.extend_from_slice(&NO_COOKIE);
    rustix::net::sendto(
        &socket,
        &request,
        SendFlags::empty(),
        &netlink::SocketAddrNetlink::new(0, 0),
    )?;
    let mut answer = vec![0u8; 8192];
    let (answered, _whole) = rustix::net::recv(&socket, &mut answer[..], RecvFlags::empty())?;
    let answer = answer.get(..answered).unwrap_or_default();
    let field = |at: usize| -> Option<[u8; 4]> { answer.get(at..at + 4)?.try_into().ok() };
    let kind = answer
        .get(4..6)
        .and_then(|kind| kind.try_into().ok())
        .map(u16::from_ne_bytes);
    if kind == Some(NLMSG_ERROR) {
        let code = field(16).map_or(0, i32::from_ne_bytes);
        return Err(io::Error::from_raw_os_error(code.saturating_neg()));
    }
    if kind != Some(SOCK_DIAG_BY_FAMILY) {
        return Err(io::Error::other("an answer that is no socket's"));
    }
    field(UID_AT)
        .map(u32::from_ne_bytes)
        .ok_or_else(|| io::Error::other("a socket answer cut short"))
}

/// The owner of the socket connected from `peer` to `local`, both on this machine, from the
/// kernel's list of TCP sockets (`net.inet.tcp.pcblist64`), which names each socket's owner.
#[cfg(target_os = "macos")]
fn owner(local: SocketAddr, peer: SocketAddr) -> io::Result<u32> {
    /// Wire facts, from the SDK's `<netinet/tcp_var.h>` `struct xtcpcb64`, packed to 4: the list's
    /// header (`struct xinpgen`), and where a record keeps its length, its ports (network order),
    /// its IP version flags, its addresses (`in_addr_4in6`, IPv4 in the last four bytes) and its
    /// socket's `so_uid`.
    const HEADER: usize = 24;
    const FOREIGN_PORT: usize = 20;
    const LOCAL_PORT: usize = 22;
    const VERSION: usize = 96;
    const FOREIGN: usize = 100;
    const LOCAL: usize = 116;
    const UID: usize = 252;
    const RECORD_MIN: usize = UID + 4;
    const INP_IPV4: u8 = 1;
    let list = pcb_list()?;
    let address = |record: &[u8], at: usize, version: u8| -> Option<IpAddr> {
        let bytes: [u8; 16] = record.get(at..at + 16)?.try_into().ok()?;
        Some(if version & INP_IPV4 != 0 {
            let [.., a, b, c, d] = bytes;
            IpAddr::from([a, b, c, d])
        } else {
            IpAddr::from(bytes)
        })
    };
    let port = |record: &[u8], at: usize| -> Option<u16> {
        Some(u16::from_be_bytes(record.get(at..at + 2)?.try_into().ok()?))
    };
    let mut at = HEADER;
    while let Some(length) = list
        .get(at..at + 4)
        .and_then(|length| length.try_into().ok())
        .map(u32::from_ne_bytes)
        .and_then(|length| usize::try_from(length).ok())
        .filter(|length| *length >= RECORD_MIN)
    {
        let Some(record) = list.get(at..at + length) else {
            break;
        };
        let version = record.get(VERSION).copied().unwrap_or(0);
        // The connecting socket's own end is `peer`, its far end `local`.
        if port(record, LOCAL_PORT) == Some(peer.port())
            && port(record, FOREIGN_PORT) == Some(local.port())
            && address(record, LOCAL, version) == Some(peer.ip())
            && address(record, FOREIGN, version) == Some(local.ip())
        {
            return record
                .get(UID..UID + 4)
                .and_then(|uid| uid.try_into().ok())
                .map(u32::from_ne_bytes)
                .ok_or_else(|| io::Error::other("a socket record cut short"));
        }
        at += length;
    }
    Err(io::Error::new(
        io::ErrorKind::NotFound,
        "no socket connected from there",
    ))
}

/// The kernel's list of TCP sockets, read whole. A list that outgrew its room between the two reads
/// is read again, at most `LIST_ATTEMPTS` times.
#[cfg(target_os = "macos")]
fn pcb_list() -> io::Result<Vec<u8>> {
    /// Resource bound: reads of a list that keeps growing.
    const LIST_ATTEMPTS: usize = 8;
    let mut last = io::Error::other("no read of the socket list");
    for _attempt in 0..LIST_ATTEMPTS {
        match pcb_list_once() {
            Err(error) if error.raw_os_error() == Some(libc::ENOMEM) => last = error,
            read => return read,
        }
    }
    Err(last)
}

#[cfg(target_os = "macos")]
fn pcb_list_once() -> io::Result<Vec<u8>> {
    const NAME: &std::ffi::CStr = c"net.inet.tcp.pcblist64";
    let mut length: libc::size_t = 0;
    // SAFETY: a null buffer asks only the length, which the kernel writes to `length`.
    let sized = unsafe {
        libc::sysctlbyname(
            NAME.as_ptr(),
            std::ptr::null_mut(),
            &raw mut length,
            std::ptr::null_mut(),
            0,
        )
    };
    if sized != 0 {
        return Err(io::Error::last_os_error());
    }
    // Room for sockets opened meanwhile; the kernel says ENOMEM past it, and that lookup fails.
    let mut list = vec![0u8; length + length / 4 + 4096];
    let mut written = list.len();
    // SAFETY: `list` holds `written` bytes, within which the kernel writes, saying how many.
    let read = unsafe {
        libc::sysctlbyname(
            NAME.as_ptr(),
            list.as_mut_ptr().cast(),
            &raw mut written,
            std::ptr::null_mut(),
            0,
        )
    };
    if read != 0 {
        return Err(io::Error::last_os_error());
    }
    list.truncate(written);
    Ok(list)
}

/// What a connection's first bytes say of whether a browser page that may not reach the port
/// sent them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Flight {
    /// Not yet told: more bytes are needed.
    Unsure,
    Admitted,
    Refused,
}

/// Judges the first bytes of a connection to loopback `port`. An HTTP request must name a loopback
/// host and come from no page of another site (`Sec-Fetch-Site`, `Origin`), unless it navigates
/// the whole page and only reads; a TLS ClientHello must ask for no host but a loopback one;
/// anything else no browser sends.
pub(super) fn judge(first: &[u8], port: u16) -> Flight {
    if first.is_empty() {
        return Flight::Unsure;
    }
    if first.first() == Some(&0x16) {
        return judge_hello(first);
    }
    let Some(line_end) = first.windows(2).position(|pair| pair == b"\r\n") else {
        // A request line still arriving is judged once it has; one longer than a head may be is
        // refused, so no URL is long enough to pass unjudged.
        let partial = first.strip_suffix(b"\r").unwrap_or(first);
        return match request_line(partial) {
            Line::Not => Flight::Admitted,
            Line::Partial | Line::Whole if first.len() < HEAD_MAX_BYTES => Flight::Unsure,
            Line::Partial | Line::Whole => Flight::Refused,
        };
    };
    if request_line(first.get(..line_end).unwrap_or_default()) != Line::Whole {
        return Flight::Admitted;
    }
    let Some(head_end) = first.windows(4).position(|window| window == b"\r\n\r\n") else {
        return if first.len() < HEAD_MAX_BYTES {
            Flight::Unsure
        } else {
            Flight::Refused
        };
    };
    let head = first.get(..head_end + 4).unwrap_or_default();
    let host_is_loopback = header(head, "host").is_some_and(|host| loopback_host(host, port));
    if host_is_loopback && !cross_site(head, loopback_origin) {
        Flight::Admitted
    } else {
        Flight::Refused
    }
}

/// How much of an HTTP/1 request line, `method SP target SP HTTP/1.x` (RFC 9112), some bytes are:
/// every browser request over cleartext opens with one, its method any token a page names.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Line {
    /// No request line starts so.
    Not,
    /// The start of one.
    Partial,
    Whole,
}

/// Wire fact: an HTTP/1 request line's version, but for its minor digit.
const VERSION: &[u8] = b"HTTP/1.";

fn request_line(line: &[u8]) -> Line {
    // RFC 9110 `tchar`.
    let token = |byte: &u8| byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(byte);
    let method = line.iter().take_while(|byte| token(byte)).count();
    if method == 0 {
        return Line::Not;
    }
    let after_method = line.get(method..).unwrap_or_default();
    let Some((&space, after_space)) = after_method.split_first() else {
        return Line::Partial;
    };
    if space != b' ' {
        return Line::Not;
    }
    let target = after_space
        .iter()
        .take_while(|byte| (0x21..0x7f).contains(*byte))
        .count();
    let after_target = after_space.get(target..).unwrap_or_default();
    // Bytes that end within the target, or right after the method's space, may still become one.
    let Some((&space, version)) = after_target.split_first() else {
        return Line::Partial;
    };
    if space != b' ' || target == 0 {
        return Line::Not;
    }
    if version.len() <= VERSION.len() {
        return if VERSION.starts_with(version) {
            Line::Partial
        } else {
            Line::Not
        };
    }
    let whole = version.len() == VERSION.len() + 1
        && version.starts_with(VERSION)
        && version.last().is_some_and(u8::is_ascii_digit);
    if whole { Line::Whole } else { Line::Not }
}

/// Whether a `Host` names loopback at `port`: `localhost` or a name under it, which a browser
/// resolves to loopback itself, or a loopback address. With no port, the port is 80.
fn loopback_host(host: &str, port: u16) -> bool {
    let host = host.to_ascii_lowercase();
    let (name, named_port) = split_port(&host);
    let port_matches = match named_port {
        Some(named) => named.parse::<u16>().ok() == Some(port),
        None => port == 80,
    };
    port_matches && loopback_name(name)
}

fn loopback_name(name: &str) -> bool {
    name == "localhost"
        || name.ends_with(".localhost")
        || name == "[::1]"
        || name
            .parse::<std::net::Ipv4Addr>()
            .is_ok_and(|address| address.is_loopback())
}

/// A `host[:port]` as its name, brackets kept for an IPv6 address, and its port.
fn split_port(host: &str) -> (&str, Option<&str>) {
    if let Some(bracketed) = host.strip_prefix('[') {
        let Some((inside, rest)) = bracketed.split_once(']') else {
            return (host, None);
        };
        let name = host.get(..inside.len() + 2).unwrap_or(host);
        return (name, rest.strip_prefix(':'));
    }
    match host.rsplit_once(':') {
        Some((name, port)) => (name, Some(port)),
        None => (host, None),
    }
}

/// An `Origin` a page of the same site as a loopback port sends: its scheme's, any port.
fn loopback_origin(origin: &Origin<'_>) -> bool {
    loopback_name(origin.name) && !origin.name.ends_with(".localhost")
}

/// A request head's `Origin`, taken apart.
pub(super) struct Origin<'origin> {
    pub(super) scheme: &'origin str,
    pub(super) name: &'origin str,
    pub(super) port: Option<&'origin str>,
}

/// Whether a browser says a page of another site sent the request: its `Sec-Fetch-Site`, or, from
/// one that sends none, an `Origin` `same_site` does not take. A navigation of the whole page that
/// only reads (`GET`, `HEAD`) is the site's, as a typed address is; one into a frame is not.
pub(super) fn cross_site(head: &[u8], same_site: impl Fn(&Origin<'_>) -> bool) -> bool {
    let reads = head.starts_with(b"GET ") || head.starts_with(b"HEAD ");
    if let Some(site) = header(head, "sec-fetch-site") {
        let navigates = header(head, "sec-fetch-mode")
            .is_some_and(|mode| mode.eq_ignore_ascii_case("navigate"))
            && header(head, "sec-fetch-dest")
                .is_some_and(|dest| dest.eq_ignore_ascii_case("document"));
        return site.eq_ignore_ascii_case("cross-site") && !(navigates && reads);
    }
    let Some(origin) = header(head, "origin") else {
        return false;
    };
    let origin = origin.to_ascii_lowercase();
    let Some((scheme, rest)) = origin.split_once("://") else {
        return true;
    };
    let (name, port) = split_port(rest);
    !same_site(&Origin { scheme, name, port })
}

/// The value of a request head's first header `name`.
pub(super) fn header<'head>(head: &'head [u8], name: &str) -> Option<&'head str> {
    let head = std::str::from_utf8(head).ok()?;
    head.split("\r\n").skip(1).find_map(|line| {
        let (field, value) = line.split_once(':')?;
        field.eq_ignore_ascii_case(name).then(|| value.trim())
    })
}

/// Judges a TLS ClientHello by the host it asks for (`server_name`): none, or a loopback one.
fn judge_hello(first: &[u8]) -> Flight {
    // The handshake message, gathered from the handshake records it may span, and no further:
    // early data and a ChangeCipherSpec may follow it in the same flight.
    let complete = |handshake: &[u8]| {
        handshake.get(1..4).is_some_and(|length| {
            let length = length
                .iter()
                .fold(0usize, |sum, byte| (sum << 8) | usize::from(*byte));
            handshake.len() >= 4 + length
        })
    };
    let mut handshake = Vec::new();
    let mut rest = first;
    while !complete(&handshake)
        && let Some((header, after)) = rest.split_first_chunk::<5>()
    {
        let [kind, major, _minor, high, low] = *header;
        if kind != 0x16 || major != 3 {
            return Flight::Refused;
        }
        let length = usize::from(u16::from_be_bytes([high, low]));
        let Some(fragment) = after.get(..length) else {
            handshake.extend_from_slice(after);
            break;
        };
        handshake.extend_from_slice(fragment);
        rest = after.get(length..).unwrap_or_default();
    }
    let Some((&[message, a, b, c], body)) = handshake.split_first_chunk::<4>() else {
        return unsure_hello(first);
    };
    let length = usize::try_from(u32::from_be_bytes([0, a, b, c])).unwrap_or(usize::MAX);
    if message != 1 || length > HELLO_MAX_BYTES {
        return Flight::Refused;
    }
    let Some(hello) = body.get(..length) else {
        return unsure_hello(first);
    };
    match server_name(hello) {
        Some(Some(name)) if loopback_name(&name.to_ascii_lowercase()) => Flight::Admitted,
        Some(None) => Flight::Admitted,
        Some(Some(_)) | None => Flight::Refused,
    }
}

fn unsure_hello(first: &[u8]) -> Flight {
    if first.len() < HELLO_MAX_BYTES + 5 {
        Flight::Unsure
    } else {
        Flight::Refused
    }
}

/// A ClientHello's `server_name`: `Some(None)` when it names none, `None` when it is malformed.
fn server_name(hello: &[u8]) -> Option<Option<String>> {
    let take = |bytes: &mut &[u8], count: usize| -> Option<Vec<u8>> {
        let (taken, rest) = bytes.split_at_checked(count)?;
        *bytes = rest;
        Some(taken.to_vec())
    };
    let length = |bytes: &mut &[u8], width: usize| -> Option<usize> {
        let taken = take(bytes, width)?;
        Some(
            taken
                .iter()
                .fold(0usize, |sum, byte| (sum << 8) | usize::from(*byte)),
        )
    };
    let mut rest = hello;
    take(&mut rest, 2 + 32)?;
    let session = length(&mut rest, 1)?;
    take(&mut rest, session)?;
    let suites = length(&mut rest, 2)?;
    take(&mut rest, suites)?;
    let compression = length(&mut rest, 1)?;
    take(&mut rest, compression)?;
    if rest.is_empty() {
        return Some(None);
    }
    let extensions = length(&mut rest, 2)?;
    let mut extensions = rest.get(..extensions)?;
    while !extensions.is_empty() {
        let kind = length(&mut extensions, 2)?;
        let size = length(&mut extensions, 2)?;
        let mut body: &[u8] = &take(&mut extensions, size)?;
        if kind != 0 {
            continue;
        }
        let _list = length(&mut body, 2)?;
        let name_kind = take(&mut body, 1)?;
        if name_kind != [0] {
            return None;
        }
        let name_length = length(&mut body, 2)?;
        let name = take(&mut body, name_length)?;
        return String::from_utf8(name).ok().map(Some);
    }
    Some(None)
}

/// A connection's read half that hands on nothing until its first bytes are judged
/// ([`judge`]), and fails, so the flow is reset and the server sent none of them, when they are
/// refused. A connection whose head the router already read starts admitted, with that head.
pub(super) struct Gate {
    read: OwnedReadHalf,
    held: Vec<u8>,
    at: usize,
    /// The port judged for, until the first bytes are admitted.
    judging: Option<u16>,
}

impl Gate {
    pub(super) fn judging(read: OwnedReadHalf, port: u16) -> Self {
        Self {
            read,
            held: Vec::new(),
            at: 0,
            judging: Some(port),
        }
    }

    pub(super) fn admitted(read: OwnedReadHalf, head: Vec<u8>) -> Self {
        Self {
            read,
            held: head,
            at: 0,
            judging: None,
        }
    }
}

impl AsyncRead for Gate {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = &mut *self;
        while let Some(port) = this.judging {
            let mut chunk = [0u8; 4096];
            let mut read = ReadBuf::new(&mut chunk);
            match Pin::new(&mut this.read).poll_read(context, &mut read) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Err(error)) => return Poll::Ready(Err(error)),
                Poll::Ready(Ok(())) => {}
            }
            let ended = read.filled().is_empty();
            this.held.extend_from_slice(read.filled());
            match judge(&this.held, port) {
                Flight::Admitted => this.judging = None,
                Flight::Refused => {
                    eprintln!(
                        "merkur agent: localhost:{port} refused a connection a page of another \
                         name or site could have opened: a request must name a loopback host at \
                         the port; `merkur forward --raw` takes any"
                    );
                    return Poll::Ready(Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        "a page that may not reach this port",
                    )));
                }
                // The connection's end before its first bytes were told apart: what came, if
                // anything, goes on, as nothing a browser sends ends that early.
                Flight::Unsure if ended => this.judging = None,
                Flight::Unsure => {}
            }
        }
        if let Some(rest) = this.held.get(this.at..).filter(|rest| !rest.is_empty()) {
            let taken = rest.len().min(buffer.remaining());
            buffer.put_slice(rest.get(..taken).unwrap_or_default());
            this.at += taken;
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut this.read).poll_read(context, buffer)
    }
}

/// An admitted connection as a flow's application end: closed with its FIN when the flow
/// completed, and with an RST otherwise, as a forwarded connection is.
pub(super) struct Admitted {
    read: Gate,
    write: OwnedWriteHalf,
    /// A TCP application's end is its FIN, which its read half takes.
    hangup: std::future::Pending<()>,
}

impl Admitted {
    /// `stream`, its first bytes judged for loopback `port`.
    pub(super) fn judging(stream: TcpStream, port: u16) -> io::Result<Self> {
        stream.set_nodelay(true)?;
        let (read, write) = stream.into_split();
        Ok(Self {
            read: Gate::judging(read, port),
            write,
            hangup: std::future::pending(),
        })
    }

    /// `stream`, unjudged: a `merkur forward --raw`, whose user took its connections as they come.
    pub(super) fn raw(stream: TcpStream) -> io::Result<Self> {
        stream.set_nodelay(true)?;
        let (read, write) = stream.into_split();
        Ok(Self::routed(read, write, Vec::new()))
    }

    /// `stream`, whose head the router read and judged.
    pub(super) fn routed(read: OwnedReadHalf, write: OwnedWriteHalf, head: Vec<u8>) -> Self {
        Self {
            read: Gate::admitted(read, head),
            write,
            hangup: std::future::pending(),
        }
    }
}

impl Local for Admitted {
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
        if let Ok(stream) = self.read.read.reunite(self.write) {
            // A socket that cannot take the option is dropped as it is.
            let _unset = stream.set_zero_linger();
        }
    }
}

/// Resets a connection the agent will not carry.
pub(super) fn reset(stream: TcpStream) {
    // A socket that cannot take the option is dropped as it is.
    let _unset = stream.set_zero_linger();
}

#[cfg(test)]
mod tests;
