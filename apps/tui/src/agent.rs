//! The local session agent: one process per account directory. It holds a tunnel session to each
//! machine a command asked for, and to each online box of the account, and keeps it open, and
//! serves those commands over a socket only the account's user can open. A box's listeners are
//! served here as they open (`ports`). A command starts the agent when none answers.

use std::collections::HashMap;
use std::fs::Permissions;
use std::future::Future;
use std::io::{self, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::{Arc, Mutex, PoisonError};

use merkur_authorization::MlDsa87Signer;
use merkur_client::auth::Delegation;
use merkur_client::session::{Config, Session, Status};
use merkur_client::uuid_v4;
use merkur_client_native::account::devices::{Device, Event, List};
use merkur_client_native::account::{Account, Credentials};
use merkur_client_native::driver::{self, OsEntropy, Output, Tunnel, TunnelFlows};
use merkur_client_native::issuer::AccountIssuer;
use merkur_identity_seal::KeyCustody;
use merkur_tunnel::Budgets;
use merkur_tunnel::client::Local;
use merkur_wire::tunnel::flow::{Exec, Target, Terminal};
use merkur_wire::tunnel::{MAX_FLOWS_PER_DELEGATION, Ports, SessionPurpose};
use serde::{Deserialize, Serialize};
use tokio::io::unix::AsyncFd;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};
use tokio::net::{TcpListener, TcpStream, UnixListener, UnixStream};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, watch};

use crate::account_store::{self, Store};
use crate::release::own_release;

mod admit;
mod ports;
pub use ports::Served;

/// The agent's socket, locks and log, in the account directory.
const SOCKET: &str = "agent.sock";
const INSTANCE_LOCK: &str = "agent.lock";
const START_LOCK: &str = "agent.start";
const LOG: &str = "agent.log";
/// Wire fact: what the agent prints once its socket answers.
const READY_LINE: &str = "ready";
const CONVERGED: &str = "Merkur on this computer was updated to the server's release; run the \
    command again";
/// Resource bound: one request line.
const REQUEST_MAX_BYTES: u64 = 4096;
/// Resource bound: the bytes one machine's flows retain until the daemon acknowledges them, and
/// the bytes they hold received and not yet taken by their local ends.
const RETAINED_BYTES: u64 = 256 << 20;
const RECEIVED_BYTES: u64 = 256 << 20;
/// Resource bound: the ephemeral ports a forward tries before both loopbacks share one free port.
const PORT_ATTEMPTS: usize = 16;
/// Resource bound: the box listeners one `merkur ports` reply names.
const SERVED_MAX: usize = 4096;

/// Where the agent keeps its state, and how its sessions reach the edge.
pub struct Options {
    pub state_directory: PathBuf,
    pub link: Link,
}

/// How the agent's sessions reach the edge. One agent serves one: a command asking for another
/// is refused, never silently given this one.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Link {
    pub edge_port: Option<u16>,
    pub relay_only: bool,
}

/// What a command asks of the agent: the request's line opens the connection.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Request {
    /// The sending command's release: an agent of another release stops, so the command starts
    /// one of its own (`connect`).
    release: String,
    link: Link,
    ask: Ask,
}

impl Request {
    pub(crate) fn new(link: Link, ask: Ask) -> Self {
        Self {
            release: own_release().to_owned(),
            link,
            ask,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Ask {
    Forward(Forward),
    /// A command on a machine; once the agent says it runs, the connection carries its exec
    /// stream (`session-wire-spec.md` §13.7) in both directions until the flow ends.
    Exec(Run),
    /// An SSH connection to the machine `host` names (`resolve_host`); once the agent says it
    /// runs, the connection carries it as it is.
    Ssh {
        host: String,
    },
    /// The account's boxes' listeners the agent serves, now and at each change, until the
    /// connection closes.
    Ports,
    /// The agent exits, ending every tunnel session.
    Stop,
}

/// A command for a machine's shell, and the terminal it runs in when it has one.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Run {
    /// A machine's id, or its name when no other machine has it.
    pub machine: String,
    pub command: String,
    pub terminal: Option<RunTerminal>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunTerminal {
    pub cols: u16,
    pub rows: u16,
    pub term: String,
}

/// A local TCP port that reaches a port on a machine's loopback, for as long as the requesting
/// connection stays open.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Forward {
    /// A machine's id, or its name when no other machine has it.
    pub machine: String,
    /// The local port, on both loopbacks; 0 takes one free on both.
    pub local: u16,
    pub remote_host: IpAddr,
    pub remote_port: u16,
    /// Takes every connection of the user's as it comes, unjudged by its first bytes: for a tool
    /// that names a host other than loopback, which a browser page of a rebound name does too.
    pub raw: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Reply {
    Listening(u16),
    /// The command runs: the exec stream follows.
    Running,
    /// The machine's tunnel session ended, and the forward with it.
    Ended(String),
    /// The agent stopped, because it was asked to or because its account changed.
    Stopped,
    /// Every box listener the agent serves.
    Ports(Vec<Served>),
    Error(String),
}

/// Serves the agent for `options`' account until it is stopped. Returns at once when another
/// agent already serves the directory.
pub async fn serve(options: Options) -> io::Result<u8> {
    let directory = account_store::prepare(&options.state_directory)?;
    // The agent holds no directory open: its working directory is the root.
    std::env::set_current_dir("/")?;
    // Held from before the instance lock until the socket answers, so a command waiting for the
    // start lock always finds the socket of whichever agent won.
    let start = lock_file(&directory, START_LOCK, true).await?;
    let instance = account_store::open(&directory.join(INSTANCE_LOCK), true)?;
    if !flock(&instance, false)? {
        return Ok(0);
    }
    let resumed = tokio::task::spawn_blocking({
        let directory = directory.clone();
        move || Store::resume(&directory)
    })
    .await
    .map_err(io::Error::other)??
    .ok_or_else(|| io::Error::other("sign in with merkur login first"))?;
    let pin = merkur_authorization::decode_exact::<32>(
        &resumed.profile.opaque_server_key,
        "OPAQUE server key",
    )
    .map_err(io::Error::other)?;
    let account = Account::new(&resumed.profile.origin, pin)
        .map_err(|error| io::Error::other(format!("{error:?}")))?;
    let socket = directory.join(SOCKET);
    // The instance lock is held: a socket file left here is a stopped agent's.
    match std::fs::remove_file(&socket) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let listener = UnixListener::bind(&socket)?;
    std::fs::set_permissions(&socket, Permissions::from_mode(0o600))?;
    let agent = Arc::new(Agent {
        instance: Mutex::new(Some(instance)),
        directory,
        delegation_id: resumed.delegation.certificate.delegation_id.clone(),
        account: Arc::new(account),
        credentials: Arc::new(Credentials::stored(&resumed.session, resumed.store)),
        delegation: Arc::new(resumed.delegation),
        delegate: resumed.delegate,
        link: options.link,
        machines: Mutex::default(),
        ports: Arc::new(ports::Shared::new()),
        converged: tokio::sync::OnceCell::new(),
    });
    announce_ready()?;
    drop(start);
    tokio::spawn(ports::follow(Arc::clone(&agent)));
    loop {
        let (stream, _peer) = listener.accept().await?;
        let agent = Arc::clone(&agent);
        tokio::spawn(async move {
            if let Err(error) = agent.handle(stream).await {
                eprintln!("merkur agent: {error}");
            }
        });
    }
}

/// Forwards a local port to `forward`'s machine through the agent until Ctrl-C or the machine's
/// tunnel session ends.
pub async fn forward(options: Options, forward: Forward) -> io::Result<u8> {
    let directory = account_store::prepare(&options.state_directory)?;
    let (machine, port) = (forward.machine.clone(), forward.remote_port);
    let request = Request::new(options.link, Ask::Forward(forward));
    // The forward lasts while this command's end stays open: dropping the write half ends it.
    let (first, mut replies, _open) = ask(&directory, &options, &request).await?;
    match first {
        Reply::Listening(local) => {
            println!("Forwarding localhost:{local} to port {port} on {machine}; Ctrl-C stops");
        }
        Reply::Error(error) | Reply::Ended(error) => {
            eprintln!("merkur: {error}");
            return Ok(1);
        }
        Reply::Stopped => return Err(io::Error::other("the agent stopped")),
        Reply::Running | Reply::Ports(_) => return Err(invalid("a reply to another request")),
    }
    tokio::select! {
        stopped = tokio::signal::ctrl_c() => stopped.map(|()| 0),
        ended = reply(&mut replies) => {
            let reason = match ended? {
                Reply::Ended(reason) | Reply::Error(reason) => reason,
                Reply::Stopped => "the agent stopped".to_owned(),
                Reply::Listening(_) | Reply::Running | Reply::Ports(_) => {
                    return Err(invalid("a second listening reply"));
                }
            };
            eprintln!("merkur: the tunnel to {machine} ended: {reason}");
            Ok(1)
        }
    }
}

/// Shows the box listeners the agent serves, and again at each change, until Ctrl-C.
pub async fn ports(options: Options) -> io::Result<u8> {
    let directory = account_store::prepare(&options.state_directory)?;
    let request = Request::new(options.link, Ask::Ports);
    let (first, mut replies, _open) = ask(&directory, &options, &request).await?;
    let mut next = first;
    loop {
        match next {
            Reply::Ports(served) => print!("{}", ports_shown(&served)),
            Reply::Error(error) | Reply::Ended(error) => {
                eprintln!("merkur: {error}");
                return Ok(1);
            }
            Reply::Stopped => return Err(io::Error::other("the agent stopped")),
            Reply::Listening(_) | Reply::Running => {
                return Err(invalid("a reply to another request"));
            }
        }
        next = tokio::select! {
            stopped = tokio::signal::ctrl_c() => return stopped.map(|()| 0),
            next = reply(&mut replies) => next?,
        };
    }
}

/// The box listeners `merkur ports` shows, one a line.
pub fn ports_shown(served: &[Served]) -> String {
    if served.is_empty() {
        return "No box listens on a port yet; Ctrl-C stops\n".to_owned();
    }
    let mut shown = String::from("Box ports; Ctrl-C stops\n");
    for listener in served {
        let here = if listener.localhost {
            format!("localhost:{}", listener.port)
        } else {
            format!("localhost:{} is taken here", listener.port)
        };
        shown.push_str(&format!(
            "  http://{}.{}.localhost  {here}\n",
            listener.port, listener.label
        ));
    }
    shown
}

/// Stops the directory's agent, if one answers: every tunnel session ends with it.
pub async fn stop(directory: &Path) -> io::Result<()> {
    let directory = account_store::prepare(directory)?;
    let Some(stream) = answered(&directory.join(SOCKET)).await? else {
        return Ok(());
    };
    let (read, mut write) = stream.into_split();
    // Stopping takes no link, and an agent of any release stops.
    let request = Request::new(
        Link {
            edge_port: None,
            relay_only: false,
        },
        Ask::Stop,
    );
    write.write_all(&request_line(&request)?).await?;
    let mut replies = BufReader::new(read).lines();
    match reply(&mut replies).await {
        Ok(Reply::Stopped) => Ok(()),
        Ok(_) => Err(invalid("an agent that did not stop")),
        // An agent that exits before its reply has stopped as well.
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => Ok(()),
        Err(error) => Err(error),
    }
}

/// The account's machines, as one snapshot of the device stream.
pub async fn machines(account: &Account, credentials: &Credentials) -> io::Result<Vec<Device>> {
    let mut events = account
        .devices(credentials, None)
        .await
        .map_err(|error| io::Error::other(format!("{error:?}")))?;
    loop {
        match events
            .next()
            .await
            .map_err(|error| io::Error::other(format!("{error:?}")))?
        {
            Some(Event::Snapshot(snapshot)) => {
                let mut list = List::default();
                list.apply(Event::Snapshot(snapshot))
                    .map_err(|error| io::Error::other(format!("{error:?}")))?;
                return Ok(list.devices);
            }
            Some(Event::SessionEnded) => {
                return Err(io::Error::other("account session revoked; sign in again"));
            }
            None => return Err(io::Error::other("machine stream ended before its snapshot")),
            Some(
                Event::Delta(_) | Event::Resume(_) | Event::Presence(_) | Event::SessionsChanged,
            ) => {}
        }
    }
}

/// The id of the machine an SSH host names, `<machine>.merkur` or `<machine>`: its id, or its name
/// as a host name ([`host_name`]) when no other machine's is the same.
pub fn resolve_host(machines: &[Device], host: &str) -> io::Result<String> {
    let name = host
        .strip_suffix(".merkur")
        .unwrap_or(host)
        .to_ascii_lowercase();
    if let Some(machine) = machines
        .iter()
        .find(|machine| machine.id.eq_ignore_ascii_case(&name))
    {
        return Ok(machine.id.clone());
    }
    let mut matches = machines
        .iter()
        .filter(|machine| host_name(&machine.name) == name);
    let first = matches
        .next()
        .ok_or_else(|| io::Error::other(format!("No machine is {name}.merkur")))?;
    if matches.next().is_some() {
        return Err(io::Error::other(format!(
            "{name}.merkur names more than one machine; use <id>.merkur"
        )));
    }
    Ok(first.id.clone())
}

/// A machine's name as a host name: lower case, each run of characters a host name cannot hold
/// one `-`, none at either end. "Work laptop" is `work-laptop`.
pub fn host_name(name: &str) -> String {
    let mut host = String::new();
    for character in name.chars() {
        if character.is_ascii_alphanumeric() {
            host.push(character.to_ascii_lowercase());
        } else if !host.is_empty() && !host.ends_with('-') {
            host.push('-');
        }
    }
    host.trim_end_matches('-').to_owned()
}

/// The id of the machine `name` names: its id, or its name when no other machine has it.
pub fn resolve_machine(machines: &[Device], name: &str) -> io::Result<String> {
    if let Some(machine) = machines.iter().find(|machine| machine.id == name) {
        return Ok(machine.id.clone());
    }
    let mut matches = machines.iter().filter(|machine| machine.name == name);
    let first = matches
        .next()
        .ok_or_else(|| io::Error::other(format!("No machine named {name}")))?;
    if matches.next().is_some() {
        return Err(io::Error::other(format!(
            "Machine name {name} is ambiguous; use its ID"
        )));
    }
    Ok(first.id.clone())
}

struct Agent {
    /// The instance lock, released as the agent stops so its replacement can start at once.
    instance: Mutex<Option<std::fs::File>>,
    directory: PathBuf,
    /// The stored delegation this agent serves; it stops once the store holds another or none.
    delegation_id: String,
    account: Arc<Account>,
    credentials: Arc<Credentials>,
    delegation: Arc<Delegation>,
    delegate: Arc<dyn KeyCustody>,
    link: Link,
    /// The tunnel session to each machine, by id.
    machines: Mutex<HashMap<String, Machine>>,
    /// The boxes whose listeners it serves.
    ports: Arc<ports::Shared>,
    /// Set once the server was found on this agent's release: no session dials before
    /// (docs/releases.md, Convergence).
    converged: tokio::sync::OnceCell<()>,
}

/// A command's connection to the agent as an exec flow's local end: it reads the command's
/// frames and writes the daemon's. The command closing its end of the connection is its input's
/// end; the connection closing altogether is the command gone, which ends the machine's command
/// too.
struct CommandLocal {
    read: BufReader<OwnedReadHalf>,
    write: OwnedWriteHalf,
    hangup: Pin<Box<dyn Future<Output = ()> + Send>>,
}

impl Local for CommandLocal {
    fn halves(
        &mut self,
    ) -> (
        &mut (dyn tokio::io::AsyncRead + Unpin + Send),
        &mut (dyn tokio::io::AsyncWrite + Unpin + Send),
        &mut (dyn Future<Output = ()> + Unpin + Send),
    ) {
        (&mut self.read, &mut self.write, &mut self.hangup)
    }

    /// Dropping it closes the connection either way: the command tells a completed flow from a
    /// lost one by whether its EXIT came first.
    fn close(self: Box<Self>, _clean: bool) {}
}

/// Resolves once the command at the other end of `connection` has gone: the connection's write
/// side closed, which a command closing only its own end, its input's, does not do.
fn hung_up(connection: &OwnedWriteHalf) -> io::Result<impl Future<Output = ()> + Send + 'static> {
    let watched = rustix::io::dup(connection.as_ref())?;
    // SAFETY: an `OwnedFd` owns its descriptor, which stays open, and the same, until it is
    // dropped with the `AsyncFd`.
    let watched =
        unsafe { AsyncFd::register_with_interest(watched, tokio::io::Interest::WRITABLE) }
            .map_err(|unregistered| io::Error::other(unregistered.to_string()))?;
    Ok(async move {
        loop {
            let Ok(mut guard) = watched.writable().await else {
                return;
            };
            if guard.ready().is_write_closed() {
                return;
            }
            // Writable but open: wait for the next change.
            guard.clear_ready();
        }
    })
}

/// One machine's tunnel session.
struct Machine {
    flows: TunnelFlows,
    /// Why its session ended, once it has.
    ended: watch::Receiver<Option<String>>,
    /// One per local connection its forwards hold open: as many as the daemon holds flows for
    /// one delegation.
    connections: Arc<Semaphore>,
    /// A box's listeners, as its session was last told them.
    ports: watch::Receiver<Option<Ports>>,
    /// Held for the session's life: the driver stops when its commands close.
    _commands: driver::Commands,
}

/// What a forward holds of its machine's tunnel session.
#[derive(Clone)]
struct Held {
    flows: TunnelFlows,
    ended: watch::Receiver<Option<String>>,
    connections: Arc<Semaphore>,
    ports: watch::Receiver<Option<Ports>>,
}

impl Agent {
    async fn handle(&self, stream: UnixStream) -> io::Result<()> {
        let (read, mut write) = stream.into_split();
        let mut read = BufReader::new(read);
        let mut line = Vec::new();
        (&mut read)
            .take(REQUEST_MAX_BYTES)
            .read_until(b'\n', &mut line)
            .await?;
        let request: Request =
            serde_json::from_slice(&line).map_err(|_malformed| invalid("a malformed request"))?;
        if let Ask::Stop = request.ask {
            return self.exit(&mut write).await;
        }
        if request.release != own_release() || !self.serves_the_store().await? {
            return self.exit(&mut write).await;
        }
        if request.link != self.link {
            let refusal = "the agent reaches machines another way; stop it with \
                `merkur-tui agent stop` and run the command again";
            return send(&mut write, &Reply::Error(refusal.to_owned())).await;
        }
        if let Err(refusal) = self.converge(Some(&mut write)).await {
            return send(&mut write, &Reply::Error(refusal)).await;
        }
        match request.ask {
            Ask::Forward(forward) => self.forward(forward, read, &mut write).await,
            Ask::Exec(run) => self.exec(run, read, write).await,
            Ask::Ssh { host } => self.ssh(&host, read, write).await,
            Ask::Ports => self.ports(read, &mut write).await,
            Ask::Stop => self.exit(&mut write).await,
        }
    }

    /// Tells the requesting connection every box listener served, then each change, until it
    /// closes.
    async fn ports(
        &self,
        mut client: BufReader<OwnedReadHalf>,
        reply: &mut OwnedWriteHalf,
    ) -> io::Result<()> {
        let mut served = self.ports.subscribe();
        let mut rest = [0; 1];
        loop {
            let now: Vec<Served> = served
                .borrow_and_update()
                .iter()
                .take(SERVED_MAX)
                .cloned()
                .collect();
            send(reply, &Reply::Ports(now)).await?;
            tokio::select! {
                changed = served.changed() => changed.map_err(io::Error::other)?,
                read = client.read(&mut rest) => {
                    return match read? {
                        0 => Ok(()),
                        _more => Err(invalid("bytes after the request")),
                    };
                }
            }
        }
    }

    /// Runs `run` on its machine, the requesting connection carrying the exec stream: its end
    /// after the command's EXIT is the command's end, and an end before it a lost flow.
    async fn exec(
        &self,
        run: Run,
        client: BufReader<OwnedReadHalf>,
        mut reply: OwnedWriteHalf,
    ) -> io::Result<()> {
        let opened = async {
            let terminal: Option<Terminal> = match run.terminal {
                Some(terminal) => Some(
                    Terminal::new(terminal.cols, terminal.rows, terminal.term)
                        .ok_or_else(|| io::Error::other("a terminal this command cannot name"))?,
                ),
                None => None,
            };
            let exec = Exec::new(run.command.into_bytes(), terminal).ok_or_else(|| {
                io::Error::other("a command of 1 to 8192 bytes, with no NUL, runs")
            })?;
            let machines = machines(&self.account, &self.credentials).await?;
            Ok::<_, io::Error>((resolve_machine(&machines, &run.machine)?, exec))
        }
        .await;
        match opened {
            Ok((machine, exec)) => {
                self.carry(&machine, Target::Exec(exec), client, reply)
                    .await
            }
            Err(error) => send(&mut reply, &Reply::Error(error.to_string())).await,
        }
    }

    /// Opens an SSH flow to the machine `host` names, carrying the command's connection as it is.
    async fn ssh(
        &self,
        host: &str,
        client: BufReader<OwnedReadHalf>,
        mut reply: OwnedWriteHalf,
    ) -> io::Result<()> {
        let machine = async {
            let machines = machines(&self.account, &self.credentials).await?;
            resolve_host(&machines, host)
        }
        .await;
        match machine {
            Ok(machine) => self.carry(&machine, Target::Ssh, client, reply).await,
            Err(error) => send(&mut reply, &Reply::Error(error.to_string())).await,
        }
    }

    /// Opens a flow to `target` on `machine` once a connection is free, the command's own
    /// connection its local end, and holds it until the flow ends.
    async fn carry(
        &self,
        machine: &str,
        target: Target,
        client: BufReader<OwnedReadHalf>,
        mut reply: OwnedWriteHalf,
    ) -> io::Result<()> {
        let Held {
            flows, connections, ..
        } = self.tunnel(machine);
        let permit = connections
            .acquire_owned()
            .await
            .map_err(|_closed| io::Error::other("the machine's connections closed"))?;
        send(&mut reply, &Reply::Running).await?;
        let hangup = Box::pin(hung_up(&reply)?);
        let outcome = flows.open(
            target,
            Box::new(CommandLocal {
                read: client,
                write: reply,
                hangup,
            }),
        );
        // The command learns the flow's end on its connection.
        let _ended = outcome.await;
        drop(permit);
        Ok(())
    }

    /// Whether the store still holds this agent's delegation: a logout or another login ends it.
    async fn serves_the_store(&self) -> io::Result<bool> {
        let directory = self.directory.clone();
        let store = tokio::task::spawn_blocking(move || Store::open(&directory))
            .await
            .map_err(io::Error::other)??;
        Ok(store.is_some_and(|store| store.delegation_id() == self.delegation_id))
    }

    /// Says the agent stopped and exits, which ends every tunnel session and closes every
    /// forwarded connection.
    async fn exit(&self, reply: &mut OwnedWriteHalf) -> io::Result<()> {
        self.leave()?;
        // The command learns of the stop from the closed socket as well.
        let _told = send(reply, &Reply::Stopped).await;
        std::process::exit(0);
    }

    /// Gives up the socket and the instance lock: a command told of the stop starts a
    /// replacement at once, and it must find neither.
    fn leave(&self) -> io::Result<()> {
        match std::fs::remove_file(self.directory.join(SOCKET)) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        drop(
            self.instance
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .take(),
        );
        Ok(())
    }

    /// Waits for the server's release to be found this agent's own, asking once for every
    /// request that waits. A server on another release has the install converge with
    /// `merkur update`, and the agent exits, telling `reply` when there is one: the next command
    /// runs the converged client, which starts an agent of its own.
    async fn converge(&self, reply: Option<&mut OwnedWriteHalf>) -> Result<(), String> {
        self.converged
            .get_or_try_init(|| async {
                match crate::release::converged_client(&self.account).await {
                    Ok(None) => Ok(()),
                    Ok(Some(_successor)) => {
                        if let Some(reply) = reply {
                            let _told = send(reply, &Reply::Error(CONVERGED.to_owned())).await;
                        }
                        self.converged_exit()
                    }
                    Err(error) => Err(error.to_string()),
                }
            })
            .await
            .map(|&()| ())
    }

    /// Asks the server's release again, as its device stream comes back: a server deploying a
    /// release ends the stream.
    async fn reconverge(&self) -> Result<(), String> {
        match crate::release::converged_client(&self.account).await {
            Ok(None) => {
                let _set = self.converged.set(());
                Ok(())
            }
            Ok(Some(_successor)) => self.converged_exit(),
            Err(error) => Err(error.to_string()),
        }
    }

    /// Exits once the install converged on the server's release.
    fn converged_exit(&self) -> ! {
        if let Err(error) = self.leave() {
            eprintln!("merkur agent: {error}");
        }
        eprintln!("merkur agent: {CONVERGED}");
        std::process::exit(0);
    }

    async fn forward(
        &self,
        forward: Forward,
        mut client: BufReader<OwnedReadHalf>,
        reply: &mut OwnedWriteHalf,
    ) -> io::Result<()> {
        let opened = async {
            if !forward.remote_host.is_loopback() {
                return Err(io::Error::other(
                    "a forward reaches only the machine's loopback",
                ));
            }
            let machines = machines(&self.account, &self.credentials).await?;
            let machine = resolve_machine(&machines, &forward.machine)?;
            let listeners = listen(forward.local)?;
            Ok((machine, listeners))
        }
        .await;
        let (machine, (v4, v6)) = match opened {
            Ok(opened) => opened,
            Err(error) => return send(reply, &Reply::Error(error.to_string())).await,
        };
        send(reply, &Reply::Listening(v4.local_addr()?.port())).await?;
        let target = Target::Connect {
            address: forward.remote_host,
            port: forward.remote_port,
        };
        let Held {
            flows,
            mut ended,
            connections,
            ..
        } = self.tunnel(&machine);
        let mut rest = [0; 1];
        let target = || Some(target.clone());
        tokio::select! {
            error = serve_connections(&v4, v6.as_ref(), &flows, &target, &connections, !forward.raw) => Err(error),
            // The command closed its end: the forward stops.
            read = client.read(&mut rest) => {
                match read? {
                    0 => Ok(()),
                    _more => Err(invalid("bytes after the request")),
                }
            }
            reason = ended_with(&mut ended) => send(reply, &Reply::Ended(reason)).await,
        }
    }

    /// `machine`'s tunnel session, opened when it has none or its last one ended. It stays open
    /// while the agent runs.
    fn tunnel(&self, machine: &str) -> Held {
        let mut machines = self.machines.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(held) = machines.get(machine)
            && held.ended.borrow().is_none()
        {
            return held.held();
        }
        let opened = self.open(machine);
        let held = opened.held();
        machines.insert(machine.to_owned(), opened);
        held
    }

    fn open(&self, machine: &str) -> Machine {
        let session = Session::new(
            Config {
                browser_node_id: uuid_v4(&mut OsEntropy),
                purpose: SessionPurpose::Tunnel,
                relay_only: self.link.relay_only,
            },
            Arc::clone(&self.delegation),
        );
        let (commands, incoming) = driver::Commands::channel();
        let (outputs, mut output) = driver::Outputs::channel();
        let tunnel = Tunnel::new(Budgets::new(RETAINED_BYTES, RECEIVED_BYTES));
        let flows = tunnel.flows.clone();
        let (ending, ended) = watch::channel(None);
        let (telling, told) = watch::channel(None);
        let issuer = Arc::new(AccountIssuer {
            account: Arc::clone(&self.account),
            credentials: Arc::clone(&self.credentials),
        });
        let delegate: Arc<dyn MlDsa87Signer> = self.delegate.clone();
        let (machine, edge_port) = (machine.to_owned(), self.link.edge_port);
        tokio::spawn(async move {
            let closing = tokio::spawn(async move {
                while let Some(delivery) = output.recv().await {
                    let (output, _lease) = delivery.into_parts();
                    if let Output::Ports(ports) = output {
                        telling.send_replace(Some(ports));
                    } else if let Output::Status(Status::Closed(reason)) = output {
                        return format!("{reason:?}");
                    }
                }
                "stopped".to_owned()
            });
            driver::run_tunnel(
                session, &machine, issuer, delegate, edge_port, incoming, outputs, tunnel,
            )
            .await;
            let reason = closing.await.unwrap_or_else(|_gone| "stopped".to_owned());
            eprintln!("merkur agent: the tunnel to {machine} ended: {reason}");
            ending.send_replace(Some(reason));
        });
        Machine {
            flows,
            ended,
            connections: Arc::new(Semaphore::new(MAX_FLOWS_PER_DELEGATION)),
            ports: told,
            _commands: commands,
        }
    }
}

impl Machine {
    fn held(&self) -> Held {
        Held {
            flows: self.flows.clone(),
            ended: self.ended.clone(),
            connections: Arc::clone(&self.connections),
            ports: self.ports.clone(),
        }
    }
}

/// A forward's listeners: 127.0.0.1 and ::1 on one port, so a name that resolves to either
/// reaches the forward, and no other user's listener can take the other. A host with no IPv6
/// loopback has no ::1 to take.
fn listen(port: u16) -> io::Result<(TcpListener, Option<TcpListener>)> {
    for _attempt in 0..PORT_ATTEMPTS {
        let v4 = ports::listener((Ipv4Addr::LOCALHOST, port).into(), false)?;
        let chosen = v4.local_addr()?.port();
        match ports::listener((Ipv6Addr::LOCALHOST, chosen).into(), false) {
            Ok(v6) => return Ok((v4, Some(v6))),
            Err(error) if ports::no_ipv6_loopback(&error) => return Ok((v4, None)),
            // An ephemeral port free on 127.0.0.1 and taken on ::1: take another.
            Err(error) if error.kind() == io::ErrorKind::AddrInUse && port == 0 => {}
            Err(error) => return Err(error),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AddrInUse,
        "no port is free on both loopbacks",
    ))
}

/// Opens a flow to where `target` says for each connection the listeners accept, at most as many
/// at once as `connections` allows, and resets one `target` says nothing for. Returns only on an
/// accept error.
async fn serve_connections(
    v4: &TcpListener,
    v6: Option<&TcpListener>,
    flows: &TunnelFlows,
    target: &(dyn Fn() -> Option<Target> + Sync),
    connections: &Arc<Semaphore>,
    judged: bool,
) -> io::Error {
    loop {
        // At the bound, no connection is accepted until one closes.
        let Ok(permit) = Arc::clone(connections).acquire_owned().await else {
            return io::Error::other("the session's connections closed");
        };
        let stream = match accept(v4, v6).await {
            Ok(stream) => stream,
            Err(error) => return error,
        };
        let port = stream.local_addr().map(|address| address.port());
        let (Ok(port), Some(target)) = (port, target()) else {
            admit::reset(stream);
            continue;
        };
        let flows = flows.clone();
        tokio::spawn(async move {
            // Another user's process, or a browser page that may not reach the port, gets nothing.
            if !admit::ours(&stream).await {
                admit::reset(stream);
                return;
            }
            let local = if judged {
                admit::Admitted::judging(stream, port)
            } else {
                admit::Admitted::raw(stream)
            };
            let Ok(local) = local else {
                return;
            };
            // The application learns the flow's end on its own socket.
            let _ended = flows.open(target, Box::new(local)).await;
            drop::<OwnedSemaphorePermit>(permit);
        });
    }
}

async fn accept(v4: &TcpListener, v6: Option<&TcpListener>) -> io::Result<TcpStream> {
    let accepted = match v6 {
        Some(v6) => tokio::select! {
            accepted = v4.accept() => accepted,
            accepted = v6.accept() => accepted,
        },
        None => v4.accept().await,
    };
    accepted.map(|(stream, _peer)| stream)
}

/// Says the agent's socket answers, then points standard output at /dev/null: the starter that
/// read this line may be gone, and nothing else is ever written there.
fn announce_ready() -> io::Result<()> {
    {
        let mut out = io::stdout().lock();
        writeln!(out, "{READY_LINE}")?;
        out.flush()?;
    }
    let null = std::fs::OpenOptions::new().write(true).open("/dev/null")?;
    rustix::stdio::dup2_stdout(&null)?;
    Ok(())
}

/// Sends `request` to the directory's agent, starting the agent when none answers: its first
/// reply, the replies that follow, and the command's end of the connection, which the request
/// lasts as long as. An agent that stopped because the store changed is replaced once.
pub(crate) async fn ask(
    directory: &Path,
    options: &Options,
    request: &Request,
) -> io::Result<(
    Reply,
    tokio::io::Lines<BufReader<OwnedReadHalf>>,
    OwnedWriteHalf,
)> {
    let line = request_line(request)?;
    for _replacement in 0..2 {
        let (read, mut write) = connect(directory, options).await?.into_split();
        write.write_all(&line).await?;
        let mut replies = BufReader::new(read).lines();
        match reply(&mut replies).await {
            // A stopped agent answers nothing else; its replacement starts on the next connect.
            Ok(Reply::Stopped) => {}
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => {}
            Ok(first) => return Ok((first, replies, write)),
            Err(error) => return Err(error),
        }
    }
    Err(io::Error::other("the agent stopped as it started"))
}

/// The agent's socket, starting the agent when none answers. Starts are taken one at a time, and
/// an agent holds the start lock until its socket answers, so two commands never race two agents.
async fn connect(directory: &Path, options: &Options) -> io::Result<UnixStream> {
    let socket = directory.join(SOCKET);
    if let Some(stream) = answered(&socket).await? {
        return Ok(stream);
    }
    let mut agent = {
        let _start = lock_file(directory, START_LOCK, true).await?;
        // Another command may have started it while this one waited.
        if let Some(stream) = answered(&socket).await? {
            return Ok(stream);
        }
        spawn_agent(directory, options)?
    };
    let stdout = agent
        .stdout
        .take()
        .ok_or_else(|| io::Error::other("the agent's output"))?;
    // Its ready line, or the end of its output when it exits; either way, whichever agent holds
    // the instance lock holds the start lock until its socket answers.
    let mut ready = String::new();
    BufReader::new(stdout).read_line(&mut ready).await?;
    drop(lock_file(directory, START_LOCK, true).await?);
    answered(&socket).await?.ok_or_else(|| {
        io::Error::other(format!(
            "the agent did not start; see {}",
            directory.join(LOG).display()
        ))
    })
}

fn spawn_agent(directory: &Path, options: &Options) -> io::Result<tokio::process::Child> {
    let log = account_store::open(&directory.join(LOG), true)?;
    log.set_len(0)?;
    let mut command = tokio::process::Command::new(std::env::current_exe()?);
    command.arg("agent").arg("--state-dir").arg(directory);
    if let Some(port) = options.link.edge_port {
        command.args(["--edge-port", &port.to_string()]);
    }
    if options.link.relay_only {
        command.arg("--relay-only");
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(log);
    // SAFETY: setsid takes no arguments, touches no memory and is async-signal-safe. The agent
    // leaves this command's session, so its Ctrl-C never reaches the agent.
    unsafe {
        command.pre_exec(|| {
            rustix::process::setsid()?;
            Ok(())
        });
    }
    command.spawn()
}

/// The agent's socket when an agent answers on it.
async fn answered(socket: &Path) -> io::Result<Option<UnixStream>> {
    match UnixStream::connect(socket).await {
        Ok(stream) => Ok(Some(stream)),
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
            ) =>
        {
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

/// The directory's lock file `name`, locked; waiting for it when `wait`.
async fn lock_file(directory: &Path, name: &str, wait: bool) -> io::Result<std::fs::File> {
    let file = account_store::open(&directory.join(name), true)?;
    tokio::task::spawn_blocking(move || {
        if flock(&file, wait)? {
            Ok(file)
        } else {
            Err(io::Error::new(io::ErrorKind::WouldBlock, "held"))
        }
    })
    .await
    .map_err(io::Error::other)?
}

/// Takes `file`'s exclusive lock, waiting for it when `wait`; `false` when another holds it.
fn flock(file: &std::fs::File, wait: bool) -> io::Result<bool> {
    use rustix::fs::FlockOperation;
    let operation = if wait {
        FlockOperation::LockExclusive
    } else {
        FlockOperation::NonBlockingLockExclusive
    };
    loop {
        match rustix::fs::flock(file, operation) {
            Ok(()) => return Ok(true),
            Err(rustix::io::Errno::INTR) => {}
            Err(rustix::io::Errno::WOULDBLOCK) => return Ok(false),
            Err(error) => return Err(error.into()),
        }
    }
}

/// Why a machine's tunnel session ended, once it has.
async fn ended_with(ended: &mut watch::Receiver<Option<String>>) -> String {
    match ended.wait_for(Option::is_some).await {
        Ok(reason) => (*reason).clone().unwrap_or_default(),
        Err(_closed) => String::new(),
    }
}

fn request_line(request: &Request) -> io::Result<Vec<u8>> {
    let mut line = serde_json::to_vec(request).map_err(io::Error::other)?;
    line.push(b'\n');
    Ok(line)
}

async fn send(write: &mut OwnedWriteHalf, reply: &Reply) -> io::Result<()> {
    let mut line = serde_json::to_vec(reply).map_err(io::Error::other)?;
    line.push(b'\n');
    write.write_all(&line).await
}

async fn reply(replies: &mut tokio::io::Lines<BufReader<OwnedReadHalf>>) -> io::Result<Reply> {
    let line = replies
        .next_line()
        .await?
        .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "the agent stopped"))?;
    serde_json::from_str(&line).map_err(|_malformed| invalid("a malformed reply"))
}

fn invalid(what: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, what)
}

#[cfg(test)]
mod tests;
