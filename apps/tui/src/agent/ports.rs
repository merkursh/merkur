//! The account's boxes' listeners, here. A box's daemon tells its tunnel session every TCP listener
//! the box's user opens (`PORTS`); the agent keeps a session open to each online box, and serves
//! each listener while the box listens on it: at `localhost:<port>` when both loopbacks have the
//! port free as it appears, and at `<port>.<box>.localhost` through its router on port 80.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use merkur_client_native::account::AccountError;
use merkur_client_native::account::devices::{Device, Event, List, Status};
use merkur_wire::tunnel::Ports;
use merkur_wire::tunnel::flow::Target;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpSocket, TcpStream};
use tokio::sync::watch;
use tokio::task::JoinHandle;

use super::{Agent, Held, accept, admit, ended_with, host_name, serve_connections};

/// Wire fact: the port `<port>.<box>.localhost` is served on, which a browser names by naming none.
const ROUTER_PORT: u16 = 80;
/// Resource bound: connections listening sockets queue before the agent accepts them.
const BACKLOG: u32 = 1024;

/// One listener of a box, as `merkur ports` shows it.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Served {
    /// The box's label in `<port>.<label>.localhost`.
    pub label: String,
    pub port: u16,
    /// Whether `localhost:<port>` reaches it too, which it does unless the port was taken here.
    pub localhost: bool,
}

/// What the agent serves of the account's boxes, and `merkur ports` is shown of it.
pub(super) struct Shared {
    boxes: Mutex<Boxes>,
    served: watch::Sender<Vec<Served>>,
}

impl Shared {
    pub(super) fn new() -> Self {
        Self {
            boxes: Mutex::default(),
            served: watch::Sender::new(Vec::new()),
        }
    }

    fn boxes(&self) -> MutexGuard<'_, Boxes> {
        self.boxes.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Tells `merkur ports` what is served now.
    fn publish(&self) {
        let served = self.boxes().served();
        self.served.send_replace(served);
    }

    pub(super) fn subscribe(&self) -> watch::Receiver<Vec<Served>> {
        self.served.subscribe()
    }
}

#[derive(Default)]
struct Boxes {
    /// Each box's id by its label.
    labels: HashMap<String, String>,
    /// Each box with a session open, by id.
    open: HashMap<String, Open>,
    /// Whether the router was started: once a box is first served.
    routing: bool,
}

/// A box's open session and the listeners it was last told of.
struct Open {
    held: Held,
    /// The loopback address each listening port is reached at on the box.
    ports: BTreeMap<u16, IpAddr>,
    /// The ports `localhost:<port>` reaches the box at.
    here: BTreeSet<u16>,
}

impl Boxes {
    /// What `merkur ports` shows: every listener of every open box.
    fn served(&self) -> Vec<Served> {
        let mut served: Vec<Served> = self
            .labels
            .iter()
            .filter_map(|(label, id)| Some((label, self.open.get(id)?)))
            .flat_map(|(label, open)| {
                open.ports.keys().map(|port| Served {
                    label: label.clone(),
                    port: *port,
                    localhost: open.here.contains(port),
                })
            })
            .collect();
        served.sort();
        served
    }

    /// The flow to open for `<port>.<label>.localhost`, and the session that carries it.
    fn route(&self, label: &str, port: u16) -> Option<(Held, Target)> {
        let open = self.open.get(self.labels.get(label)?)?;
        let address = *open.ports.get(&port)?;
        Some((open.held.clone(), Target::Connect { address, port }))
    }
}

/// Each box's label: its name as a host name, and when that is no box's alone, or empty, the name
/// and the first six characters of its id.
pub(super) fn labels(boxes: &[&Device]) -> HashMap<String, String> {
    let mut named: HashMap<String, usize> = HashMap::new();
    for machine in boxes {
        *named.entry(host_name(&machine.name)).or_default() += 1;
    }
    boxes
        .iter()
        .map(|machine| {
            let name = host_name(&machine.name);
            let label = if name.is_empty() || named.get(&name).copied().unwrap_or(0) > 1 {
                let id: String = machine.id.chars().take(6).collect();
                host_name(&format!("{name} {id}"))
            } else {
                name
            };
            (label, machine.id.clone())
        })
        .collect()
}

/// Follows the account's machines for the agent's life, opening a session to each online box that
/// has none. A stream that breaks is made again on the device stream's schedule; one the server
/// refuses for the account ends it.
pub(super) async fn follow(agent: Arc<Agent>) {
    let mut list = List::default();
    let mut failures = 0u32;
    loop {
        // No box session dials before the server is found on the agent's release, and a stream
        // that ended may have ended for a deploy of another.
        let converged = if failures == 0 {
            agent.converge(None).await
        } else {
            agent.reconverge().await
        };
        if let Err(error) = converged {
            eprintln!("merkur agent: {error}");
            failures = failures.saturating_add(1);
            crate::workspace::reconnect(failures).await;
            continue;
        }
        match agent
            .account
            .devices(&agent.credentials, list.cursor.as_ref())
            .await
        {
            Ok(mut stream) => loop {
                match stream.next().await {
                    Ok(Some(Event::SessionEnded)) => return,
                    Ok(Some(event)) => {
                        let synchronized = matches!(event, Event::Snapshot(_) | Event::Resume(_));
                        let Ok(changed) = list.apply(event) else {
                            // A gap has an exact repair: a full snapshot.
                            list.cursor = None;
                            break;
                        };
                        if synchronized {
                            failures = 0;
                        }
                        if changed || synchronized {
                            machines_changed(&agent, &list.devices);
                        }
                    }
                    Ok(None) | Err(_) => break,
                }
            },
            Err(AccountError::Refused { status: 401, .. }) => {
                eprintln!("merkur agent: the account session ended; box ports stop following");
                return;
            }
            Err(_unreached) => {}
        }
        failures = failures.saturating_add(1);
        crate::workspace::reconnect(failures).await;
    }
}

fn machines_changed(agent: &Agent, devices: &[Device]) {
    let shared = &agent.ports;
    let boxes: Vec<&Device> = devices
        .iter()
        .filter(|machine| machine.box_size.is_some())
        .collect();
    let mut state = shared.boxes();
    state.labels = labels(&boxes);
    for machine in boxes {
        if machine.status == Status::Offline || state.open.contains_key(&machine.id) {
            continue;
        }
        let held = agent.tunnel(&machine.id);
        state.open.insert(
            machine.id.clone(),
            Open {
                held: held.clone(),
                ports: BTreeMap::new(),
                here: BTreeSet::new(),
            },
        );
        tokio::spawn(serve(Arc::clone(shared), machine.id.clone(), held));
        if !state.routing {
            state.routing = true;
            tokio::spawn(route(Arc::clone(shared)));
        }
    }
    drop(state);
    shared.publish();
}

/// Serves one box's listeners until its session ends: each port it is told of at
/// `localhost:<port>` when both loopbacks have it free then, until the box stops listening on it.
pub(super) async fn serve(shared: Arc<Shared>, id: String, held: Held) {
    let Held {
        flows,
        mut ended,
        connections,
        mut ports,
    } = held;
    let mut here: BTreeMap<u16, JoinHandle<()>> = BTreeMap::new();
    // Ports told and found taken here, until the box stops listening on them.
    let mut taken: BTreeSet<u16> = BTreeSet::new();
    loop {
        tokio::select! {
            changed = ports.changed() => {
                if changed.is_err() {
                    break;
                }
                let reached = reached(ports.borrow_and_update().as_ref());
                taken.retain(|port| reached.contains_key(port));
                let gone: Vec<u16> = here.keys().filter(|port| !reached.contains_key(port)).copied().collect();
                for port in gone {
                    if let Some(task) = here.remove(&port) {
                        close(task).await;
                    }
                }
                for port in reached.keys() {
                    if here.contains_key(port) || taken.contains(port) {
                        continue;
                    }
                    let Some((v4, v6)) = bind(*port).await else {
                        taken.insert(*port);
                        continue;
                    };
                    let (shared, id, port, flows, connections) =
                        (Arc::clone(&shared), id.clone(), *port, flows.clone(), Arc::clone(&connections));
                    here.insert(port, tokio::spawn(async move {
                        let target = || shared.boxes().target(&id, port);
                        let error = serve_connections(&v4, v6.as_ref(), &flows, &target, &connections, true).await;
                        eprintln!("merkur agent: localhost:{port} stopped: {error}");
                    }));
                }
                let mut state = shared.boxes();
                if let Some(open) = state.open.get_mut(&id) {
                    open.ports = reached;
                    open.here = here.keys().copied().collect();
                }
                drop(state);
                shared.publish();
            }
            reason = ended_with(&mut ended) => {
                eprintln!("merkur agent: box {id} stopped serving its ports: {reason}");
                break;
            }
        }
    }
    for task in here.into_values() {
        close(task).await;
    }
    shared.boxes().open.remove(&id);
    shared.publish();
}

/// Stops a port's serving: its listeners are closed once its task is gone.
async fn close(task: JoinHandle<()>) {
    task.abort();
    let _cancelled = task.await;
}

impl Boxes {
    /// Where a connection to `localhost:<port>` for box `id` goes now, if the box listens there.
    fn target(&self, id: &str, port: u16) -> Option<Target> {
        let address = *self.open.get(id)?.ports.get(&port)?;
        Some(Target::Connect { address, port })
    }
}

/// The address each port a box listens on is reached at: the first its `PORTS` names, IPv4 first.
fn reached(ports: Option<&Ports>) -> BTreeMap<u16, IpAddr> {
    let mut reached = BTreeMap::new();
    for (address, port) in ports.map(Ports::listeners).unwrap_or_default() {
        reached.entry(*port).or_insert(*address);
    }
    reached
}

/// `port` on 127.0.0.1 and ::1, or `None` when another program listens on it here. A host with no
/// IPv6 loopback has no ::1 to take.
///
/// The kernel refuses the port to a plain socket for another program's listener, and for earlier
/// connections on it still in TIME_WAIT, which a box server restarting leaves behind. Linux binds
/// with `SO_REUSEADDR` at once: it still refuses a port anything listens on, the wildcard address
/// included, and a connection the listener accepts inherits the option, without which that
/// connection's TIME_WAIT would keep even a later `SO_REUSEADDR` socket off the port. macOS would
/// let such a socket take a listener's port on the wildcard address, so there it is bound with the
/// option only after a plain bind fails and a connection to the port is refused on both loopbacks,
/// the kernel's word that nothing listens there. An application that starts listening on the
/// wildcard address between that refusal and the bind loses its loopback connections to the agent.
pub(super) async fn bind(port: u16) -> Option<(TcpListener, Option<TcpListener>)> {
    if cfg!(target_os = "macos") {
        if let Some(bound) = bind_both(port, false) {
            return Some(bound);
        }
        if listened(port).await {
            return None;
        }
    }
    bind_both(port, true)
}

fn bind_both(port: u16, reuse: bool) -> Option<(TcpListener, Option<TcpListener>)> {
    let v4 = listener(SocketAddr::from((Ipv4Addr::LOCALHOST, port)), reuse).ok()?;
    match listener(SocketAddr::from((Ipv6Addr::LOCALHOST, port)), reuse) {
        Ok(v6) => Some((v4, Some(v6))),
        Err(error) if no_ipv6_loopback(&error) => Some((v4, None)),
        Err(_taken) => None,
    }
}

/// Whether anything here accepts a connection to `port` on a loopback.
async fn listened(port: u16) -> bool {
    for address in [
        IpAddr::V4(Ipv4Addr::LOCALHOST),
        IpAddr::V6(Ipv6Addr::LOCALHOST),
    ] {
        match TcpStream::connect((address, port)).await {
            Err(error)
                if error.kind() == io::ErrorKind::ConnectionRefused || no_ipv6_loopback(&error) => {
            }
            // Accepted, or refused some other way: something holds the port.
            Ok(_) | Err(_) => return true,
        }
    }
    false
}

/// Whether binding ::1 failed because the host has no IPv6 loopback.
pub(super) fn no_ipv6_loopback(error: &io::Error) -> bool {
    matches!(
        error.raw_os_error(),
        Some(libc::EADDRNOTAVAIL | libc::EAFNOSUPPORT)
    )
}

/// A listening socket on `address`. Without `reuse` (`SO_REUSEADDR`), an application listening on
/// the wildcard address on the same port keeps it from the port, which on macOS a socket with it
/// takes, connections and all.
pub(super) fn listener(address: SocketAddr, reuse: bool) -> io::Result<TcpListener> {
    let socket = match address {
        SocketAddr::V4(_) => TcpSocket::new_v4()?,
        SocketAddr::V6(_) => TcpSocket::new_v6()?,
    };
    socket.set_reuseaddr(reuse)?;
    socket.bind(address)?;
    socket.listen(BACKLOG)
}

/// The router's listener on port 80 of `loopback`'s family.
#[cfg(not(target_os = "macos"))]
fn router_listener(loopback: SocketAddr) -> io::Result<TcpListener> {
    listener(loopback, false)
}

/// The router's listener on port 80 of `loopback`'s family. XNU keeps a port below 1024 on any
/// address but the wildcard for root (`in_pcbbind`), so the socket takes the wildcard address
/// scoped to `lo0` (`IP_BOUND_IF`, `IPV6_BOUND_IF`): it answers only through loopback, so no other
/// host completes a connection to it, and `admit::ours` admits only this user's own sockets. The
/// IPv6 socket takes no IPv4 connection, which the IPv4 one serves.
#[cfg(target_os = "macos")]
fn router_listener(loopback: SocketAddr) -> io::Result<TcpListener> {
    use std::os::fd::AsRawFd;

    let (socket, wildcard, level, option) = match loopback {
        SocketAddr::V4(_) => (
            TcpSocket::new_v4()?,
            SocketAddr::from((Ipv4Addr::UNSPECIFIED, loopback.port())),
            libc::IPPROTO_IP,
            libc::IP_BOUND_IF,
        ),
        SocketAddr::V6(_) => {
            let socket = TcpSocket::new_v6()?;
            rustix::net::sockopt::set_ipv6_v6only(&socket, true)?;
            (
                socket,
                SocketAddr::from((Ipv6Addr::UNSPECIFIED, loopback.port())),
                libc::IPPROTO_IPV6,
                libc::IPV6_BOUND_IF,
            )
        }
    };
    // SAFETY: the name is a NUL-terminated string that outlives the call.
    let index = unsafe { libc::if_nametoindex(c"lo0".as_ptr()) };
    if index == 0 {
        return Err(io::Error::last_os_error());
    }
    let index = libc::c_int::try_from(index).map_err(io::Error::other)?;
    // SAFETY: `socket` owns a live descriptor, and the option reads one `c_int` from a live local.
    let set = unsafe {
        libc::setsockopt(
            socket.as_raw_fd(),
            level,
            option,
            std::ptr::from_ref(&index).cast(),
            libc::socklen_t::try_from(std::mem::size_of::<libc::c_int>())
                .map_err(io::Error::other)?,
        )
    };
    if set != 0 {
        return Err(io::Error::last_os_error());
    }
    socket.bind(wildcard)?;
    socket.listen(BACKLOG)
}

/// Serves `<port>.<box>.localhost` on port 80 of both loopbacks for the agent's life. When the
/// port cannot be had, it says what would free it and serves nothing.
async fn route(shared: Arc<Shared>) {
    let v4 = match router_listener(SocketAddr::from((Ipv4Addr::LOCALHOST, ROUTER_PORT))) {
        Ok(v4) => v4,
        Err(error) => {
            eprintln!("merkur agent: {}", unroutable(&error));
            return;
        }
    };
    let v6 = match router_listener(SocketAddr::from((Ipv6Addr::LOCALHOST, ROUTER_PORT))) {
        Ok(v6) => Some(v6),
        Err(error) if no_ipv6_loopback(&error) => None,
        Err(error) => {
            eprintln!("merkur agent: {}", unroutable(&error));
            return;
        }
    };
    let heads = Arc::new(Mutex::new(Heads::default()));
    loop {
        let stream = match accept(&v4, v6.as_ref()).await {
            Ok(stream) => stream,
            Err(error) => {
                eprintln!("merkur agent: <port>.<box>.localhost stopped: {error}");
                return;
            }
        };
        let shared = Arc::clone(&shared);
        let mut reading = heads.lock().unwrap_or_else(PoisonError::into_inner);
        let id = reading.next;
        reading.next += 1;
        // At the bound, the connection that has sent its head longest gives way.
        if reading.order.len() >= HEADS_MAX
            && let Some((_, oldest)) = reading.order.pop_front()
        {
            oldest.abort();
        }
        let read = HeadRead {
            heads: Arc::clone(&heads),
            id,
        };
        let task = tokio::spawn(async move {
            if !admit::ours(&stream).await {
                admit::reset(stream);
                return;
            }
            if let Err(error) = forward_request(&shared, stream, read).await {
                eprintln!("merkur agent: a <port>.<box>.localhost request: {error}");
            }
        });
        // Taken while the lock is held, so the task cannot leave the list before it is on it.
        reading.order.push_back((id, task.abort_handle()));
    }
}

/// Resource bound: connections the router reads the heads of at once.
const HEADS_MAX: usize = 64;

/// The connections the router is reading the heads of, oldest first.
#[derive(Default)]
struct Heads {
    next: u64,
    order: std::collections::VecDeque<(u64, tokio::task::AbortHandle)>,
}

/// A connection's place among those the router reads heads of, which it leaves when dropped.
struct HeadRead {
    heads: Arc<Mutex<Heads>>,
    id: u64,
}

impl Drop for HeadRead {
    fn drop(&mut self) {
        let mut heads = self.heads.lock().unwrap_or_else(PoisonError::into_inner);
        heads.order.retain(|(id, _)| *id != self.id);
    }
}

/// Why port 80 cannot be had, with what would free it.
fn unroutable(error: &io::Error) -> String {
    // macOS lets any user have the port on the wildcard address, which `router_listener` takes.
    if cfg!(target_os = "linux") && error.kind() == io::ErrorKind::PermissionDenied {
        return format!(
            "<port>.<box>.localhost needs port {ROUTER_PORT}, which this system keeps for root; \
             allow it with: sudo sysctl -w net.ipv4.ip_unprivileged_port_start={ROUTER_PORT}"
        );
    }
    if error.kind() == io::ErrorKind::AddrInUse {
        return format!(
            "<port>.<box>.localhost needs port {ROUTER_PORT}, which another program here holds; \
             localhost:<port> still serves each box port it could take"
        );
    }
    format!("<port>.<box>.localhost cannot listen on port {ROUTER_PORT}: {error}")
}

/// Reads a request's head, holding `reading` until it has, and forwards the connection, the head
/// first, to the box and port its `Host` names. A request for no box port, or one a page of another
/// site sends, is answered here.
pub(super) async fn forward_request<Reading>(
    shared: &Shared,
    mut stream: TcpStream,
    reading: Reading,
) -> io::Result<()> {
    stream.set_nodelay(true)?;
    let head = read_head(&mut stream).await?;
    drop(reading);
    let Some(head) = head else {
        return Ok(());
    };
    let Some((port, label)) = host(&head) else {
        return answer(
            &mut stream,
            "400 Bad Request",
            "Name a box port: <port>.<box>.localhost\n",
        )
        .await;
    };
    if cross_site(&head, &label) {
        let told = "A page of another site cannot reach a box's ports\n";
        return answer(&mut stream, "403 Forbidden", told).await;
    }
    let Some((held, target)) = shared.boxes().route(&label, port) else {
        let told = format!("No box {label} listens on port {port}\n");
        return answer(&mut stream, "404 Not Found", &told).await;
    };
    // A connection waits for no permit outside the bound on heads: past the session's flows, it
    // is told so.
    let Ok(permit) = Arc::clone(&held.connections).try_acquire_owned() else {
        let told = "The box has as many connections open as it takes\n";
        return answer(&mut stream, "503 Service Unavailable", told).await;
    };
    let (read, write) = stream.into_split();
    let local = admit::Admitted::routed(read, write, head);
    let _ended = held.flows.open(target, Box::new(local)).await;
    drop(permit);
    Ok(())
}

/// A request's head, through the blank line ending it; `None` when the connection closed first.
async fn read_head(stream: &mut TcpStream) -> io::Result<Option<Vec<u8>>> {
    let mut head = Vec::with_capacity(1024);
    let mut chunk = [0u8; 2048];
    loop {
        let read = stream.read(&mut chunk).await?;
        let Some(read) = chunk.get(..read).filter(|read| !read.is_empty()) else {
            return Ok(None);
        };
        head.extend_from_slice(read);
        if head.windows(4).any(|window| window == b"\r\n\r\n") {
            return Ok(Some(head));
        }
        if head.len() > admit::HEAD_MAX_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "a request head past its bound",
            ));
        }
    }
}

/// Whether a browser says a page of a site other than the box's sent the request
/// ([`admit::cross_site`]): the box's site is its ports, `http://<port>.<label>.localhost`.
pub(super) fn cross_site(head: &[u8], label: &str) -> bool {
    let site = format!("{label}.localhost");
    admit::cross_site(head, |origin| {
        origin.scheme == "http"
            && matches!(origin.port, None | Some("80"))
            && (origin.name == site || origin.name.ends_with(&format!(".{site}")))
    })
}

/// The port and the box label a request's `Host`, `<port>.<label>.localhost`, names.
pub(super) fn host(head: &[u8]) -> Option<(u16, String)> {
    let value = admit::header(head, "host")?.to_ascii_lowercase();
    let name = match value.rsplit_once(':') {
        Some((name, port)) if port == ROUTER_PORT.to_string() => name,
        Some(_other_port) => return None,
        None => value.as_str(),
    };
    let (port, label) = name.strip_suffix(".localhost")?.split_once('.')?;
    let port = port.parse::<u16>().ok().filter(|port| *port != 0)?;
    (!label.is_empty() && !label.contains('.')).then(|| (port, label.to_owned()))
}

/// Answers a request here, and closes its connection.
async fn answer(stream: &mut TcpStream, status: &str, body: &str) -> io::Result<()> {
    let response = format!(
        "HTTP/1.1 {status}\r\ncontent-type: text/plain; charset=utf-8\r\nx-content-type-options: nosniff\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(response.as_bytes()).await?;
    stream.shutdown().await
}

#[cfg(test)]
mod tests;
