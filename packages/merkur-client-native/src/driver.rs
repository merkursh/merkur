//! Runs one [`Session`] on tokio: performs its actions, feeds it carrier
//! events and timers, and hands its output to the viewer.
//!
//! The loop owns the session outright; carriers, dials and issuance requests
//! run as tasks that report back through one channel. A keystroke goes from
//! `commands` into the session and out as a datagram in the same turn: nothing
//! on that path waits for a timer.

use futures::future::BoxFuture;
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;

use merkur_authorization::{MlDsa87Signer, SIGNATURE_BYTES};
use merkur_client::Entropy;
use merkur_client::input_sequence::InputMapping;
use merkur_client::liveness::PathKind;
use merkur_client::session::geometry::GeometryStatus;
use merkur_client::session::graphics::{FinitePart, GraphicsAsset, GraphicsDemand};
use merkur_client::session::{Action, ConnId, DisplayFence, DisplayResume, Event, Session, Status};
use merkur_wire::protocol::{DisplayAckPayload, OpenUrlId};
use rand_core::RngCore;
use tokio::sync::mpsc;
use tokio::time::Instant;

use crate::account::AccountError;
use crate::carrier::{Carrier, Finite, Inbound, InboundDelivery, Preface};
use crate::issuer::Issuer;

mod output;
pub use output::{Delivery, Outputs};
mod command;
pub use command::{CommandDelivery, CommandReceiver, CommandSendError, Commands};

/// The operating system's randomness.
pub struct OsEntropy;

impl Entropy for OsEntropy {
    fn fill(&mut self, bytes: &mut [u8]) {
        rand_core::OsRng.fill_bytes(bytes);
    }
}

/// What a running session hands its viewer.
pub enum Output {
    /// Cumulative host input released by an authenticated ACK or genesis.
    InputAcknowledged(u32),
    Terminal {
        channel: u8,
        datagram: bool,
        payload: Vec<u8>,
        /// The numbering input went out under when this arrived.
        input: InputMapping,
    },
    DisplayFence(DisplayFence),
    TerminalUi(merkur_wire::terminal_ui::TerminalUi),
    OpenUrl {
        id: OpenUrlId,
        url: String,
    },
    /// A verified graphics asset of the scene of display lineage `epoch`.
    GraphicsAsset {
        epoch: u32,
        key: String,
        asset: GraphicsAsset,
        bytes: Vec<u8>,
    },
    Status(Status),
    /// A recovery attempt failed and the next waits out its backoff;
    /// `failures` counts consecutive failures since the session was last
    /// ready. What a host offers its own way out (Retry) on.
    RetryScheduled {
        failures: u32,
    },
    /// Who owns the shared terminal's size, as the daemon last stated it.
    GeometryState(GeometryStatus),
    /// The daemon's animation clock, read within a round trip of `rtt_ms`
    /// that just ended.
    GraphicsClock {
        monotonic_us: u64,
        rtt_ms: u64,
    },
    /// Which path now carries the session: the edge relay or the direct one.
    Path(PathKind),
    /// Authenticated opt-in performance evidence.
    Observation(Box<merkur_client::session::observation::Observation>),
    /// A tunnel session's box listeners, the whole set, each replacing the last.
    Ports(merkur_wire::tunnel::Ports),
    /// One attempt to make the session ready, after a phase it reached or at
    /// its end (`ended`).
    Recovery {
        outcome: Box<merkur_client::session::recovery::RecoveryOutcome>,
        ended: bool,
    },
    /// Why the server refused the issuance the session asked for.
    IssuanceRefused(AccountError),
}

/// What the viewer's side hands the running session.
pub enum Command {
    /// One input record, numbered by the host's own contiguous counter;
    /// `modelled` when the viewer's speculative model painted its effect.
    Input {
        local_seq: u32,
        record: Vec<u8>,
        modelled: bool,
    },
    DisplayAck {
        payload: DisplayAckPayload,
        durable: bool,
    },
    SnapshotRequest,
    OpenUrlAcknowledged(OpenUrlId),
    ResyncRows {
        generation: u32,
        rows: Vec<u16>,
    },
    RowHashes {
        generation: u32,
        rows: Vec<(u16, u64)>,
    },
    DisplayResume(DisplayResume),
    /// The assets the viewer's scene of display lineage `epoch` needs.
    GraphicsDemand {
        epoch: u32,
        demands: Vec<GraphicsDemand>,
    },
    /// The host's viewport: cells, and one cell in logical pixels when the
    /// host knows them.
    Viewport {
        cols: u16,
        rows: u16,
        cell: Option<(f64, f64)>,
    },
    /// Whether the host's window is the focused one.
    Focused(bool),
    /// The user asked for the shared geometry.
    TakeGeometry,
    /// What a browser's host measures of itself, as an encoded control frame.
    #[cfg(merkur_sim)]
    Observation(Vec<u8>),
}

impl Drop for Command {
    fn drop(&mut self) {
        if let Self::Input { record, .. } = self {
            use zeroize::Zeroize;
            record.zeroize();
        }
    }
}

enum Task {
    Issued(Result<Box<merkur_client::issuance::Issuance>, AccountError>),
    Renewed(Result<merkur_client::issuance::RenewalCapability, AccountError>),
    Resumed(Result<merkur_client::issuance::Resumed, AccountError>),
    /// The delegate's signature for one session request; `None` when the
    /// signer failed.
    Signed(u64, Option<Box<[u8; SIGNATURE_BYTES]>>),
    Dialed(ConnId, Result<Carrier, String>),
    Carrier(Inbound),
}

#[derive(Default)]
struct PendingWrites(HashMap<(ConnId, u8), BoxFuture<'static, bool>>);
impl PendingWrites {
    fn insert(&mut self, conn: ConnId, channel: u8, pending: crate::carrier::Pending) {
        self.insert_future(conn, channel, Box::pin(pending.admit()));
    }
    fn insert_future(&mut self, conn: ConnId, channel: u8, future: BoxFuture<'static, bool>) {
        assert!(
            self.0.insert((conn, channel), future).is_none(),
            "one pending record per writer"
        );
    }
    fn retire(&mut self, conn: ConnId) {
        self.0.retain(|(owner, _), _| *owner != conn);
    }
    fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    async fn ready(&mut self) -> (ConnId, u8, bool) {
        futures::future::poll_fn(|cx| {
            let ready =
                self.0
                    .iter_mut()
                    .find_map(|(key, future)| match future.as_mut().poll(cx) {
                        std::task::Poll::Ready(admitted) => Some((*key, admitted)),
                        std::task::Poll::Pending => None,
                    });
            match ready {
                Some(((conn, channel), admitted)) => {
                    self.0.remove(&(conn, channel));
                    std::task::Poll::Ready((conn, channel, admitted))
                }
                None => std::task::Poll::Pending,
            }
        })
        .await
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum TaskOwner {
    Issuance,
    Renewal,
    /// A resume is its own request: a renewal sent meanwhile does not abort it.
    Resume,
    Signature(u64),
    Dial(ConnId),
    PathWatcher,
}
#[derive(Default)]
struct OwnedTasks(
    HashMap<TaskOwner, tokio::task::JoinHandle<()>>,
    Vec<tokio::task::JoinHandle<()>>,
);
impl OwnedTasks {
    fn abort(&mut self, owner: TaskOwner) {
        if let Some(task) = self.0.remove(&owner) {
            task.abort();
            self.1.push(task);
        }
        crate::traversal::reap_finished(&mut self.1, "driver");
    }
    fn abort_all(&mut self) {
        for (_, task) in self.0.drain() {
            task.abort();
            self.1.push(task);
        }
        crate::traversal::reap_finished(&mut self.1, "driver");
    }
    async fn stop(&mut self) {
        self.abort_all();
        crate::traversal::drain_tasks(std::mem::take(&mut self.1), "driver").await;
    }
    fn spawn(
        &mut self,
        owner: TaskOwner,
        future: impl std::future::Future<Output = ()> + Send + 'static,
    ) {
        self.abort(owner);
        self.0.insert(owner, tokio::spawn(future));
    }
    fn finish(&mut self, task: &Task) {
        let owner = match task {
            Task::Issued(_) => TaskOwner::Issuance,
            Task::Renewed(_) => TaskOwner::Renewal,
            Task::Resumed(_) => TaskOwner::Resume,
            Task::Signed(id, _) => TaskOwner::Signature(*id),
            Task::Dialed(conn, _) => TaskOwner::Dial(*conn),
            Task::Carrier(_) => return,
        };
        if let Some(task) = self.0.remove(&owner) {
            self.1.push(task);
        }
        crate::traversal::reap_finished(&mut self.1, "driver");
    }
}
impl Drop for OwnedTasks {
    fn drop(&mut self) {
        for (_, task) in self.0.drain() {
            task.abort();
        }
        for task in self.1.drain(..) {
            task.abort();
        }
    }
}

/// Connects `session` to `daemon_id` and runs it until the session closes or
/// `commands` ends.
///
/// Issuances and renewal capabilities come from `issuer`. `edge_port`
/// replaces the port of every issued edge URL. Only the e2e harness sets it:
/// its proxy gives each peer role its own listener, and the edge registers the
/// daemon's.
pub async fn run(
    session: Session,
    daemon_id: &str,
    issuer: Arc<dyn Issuer>,
    delegate: Arc<dyn MlDsa87Signer>,
    edge_port: Option<u16>,
    commands: CommandReceiver,
    output: Outputs,
) {
    drive_session(
        (session, crate::traversal::Owner::new()),
        daemon_id,
        issuer,
        delegate,
        edge_port,
        commands,
        output,
        None,
    )
    .await;
}

/// A client's flows to one daemon, as a tunnel session's driver carries them.
pub type TunnelFlows = merkur_tunnel::client::Flows<wtransport::Connection, wtransport::RecvStream>;

/// A client's flows to one daemon, and the releases they owe it.
pub struct Tunnel {
    pub flows: TunnelFlows,
    releases: mpsc::UnboundedReceiver<u64>,
}

impl Tunnel {
    /// A tunnel's flows within `budgets`; the host opens flows on a clone of `flows`.
    pub fn new(budgets: merkur_tunnel::Budgets) -> Self {
        let (flows, releases) = merkur_tunnel::client::Flows::new(budgets);
        Self { flows, releases }
    }
}

/// Resource bound: the releases a tunnel holds unsent. Its own flows' ids span less than one
/// delegation's window and a `TUNNEL_READY` names at most one set, so only ids a daemon makes up
/// pass it; one dropped there is still held by the daemon, which names it again.
const OWED_RELEASES_MAX: usize = 2 * merkur_wire::tunnel::MAX_FLOWS_PER_DELEGATION;

/// [`run`] for a tunnel session (`Config::purpose` is `Tunnel`): its driver also carries
/// `tunnel`. Every flow segment the daemon opens goes to its flows, each authentication's
/// `TUNNEL_READY` reconciles them on the interactive lane, and their releases leave as
/// `FLOW_RELEASE`. The flows end with the session, whatever ended it: a session closes only for
/// good, and a superseded one recovers nothing.
#[expect(
    clippy::too_many_arguments,
    reason = "`run`'s arguments and the tunnel the session carries"
)]
pub async fn run_tunnel(
    session: Session,
    daemon_id: &str,
    issuer: Arc<dyn Issuer>,
    delegate: Arc<dyn MlDsa87Signer>,
    edge_port: Option<u16>,
    commands: CommandReceiver,
    output: Outputs,
    tunnel: Tunnel,
) {
    drive_session(
        (session, crate::traversal::Owner::new()),
        daemon_id,
        issuer,
        delegate,
        edge_port,
        commands,
        output,
        Some(tunnel),
    )
    .await;
}

/// A tunnel as its session's driver keeps it in step with the session, whatever the host's
/// output is doing.
struct Carried {
    tunnel: Tunnel,
    /// Releases owed and not yet sealed.
    owed: std::collections::BTreeSet<u64>,
    /// The session's last `TUNNEL_READY`, until an interactive carrier takes its route.
    pending: Option<(merkur_wire::tunnel::TunnelReady, merkur_e2e::FlowHandle)>,
    /// The interactive lane the flows' route last named.
    lane: Option<ConnId>,
}

impl Carried {
    fn new(tunnel: Tunnel) -> Self {
        Self {
            tunnel,
            owed: std::collections::BTreeSet::new(),
            pending: None,
            lane: None,
        }
    }

    fn owe(&mut self, flow: u64) {
        if self.owed.len() < OWED_RELEASES_MAX {
            self.owed.insert(flow);
        }
    }

    /// Takes the session's `TUNNEL_READY` and its releases. A `TUNNEL_READY` reconciles the
    /// flows on the interactive lane once its carrier is held, while its keys are still the
    /// session's; a new interactive lane under the same keys moves the route to it.
    fn step(&mut self, session: &mut Session, carriers: &HashMap<ConnId, Carrier>) {
        if let Some(ready) = session.take_tunnel_ready() {
            self.pending = Some(ready);
        }
        if self
            .pending
            .as_ref()
            .is_some_and(|(_, flows)| !flows.is_live())
        {
            // A newer authentication retired its keys, and brings its own.
            self.pending = None;
        }
        let lane = session.interactive_lane();
        if let Some(connection) = lane
            .and_then(|lane| carriers.get(&lane))
            .map(Carrier::connection)
        {
            if let Some((ready, flows)) = self.pending.take() {
                self.tunnel.flows.ready(
                    &ready,
                    merkur_tunnel::Route {
                        flows,
                        carrier: connection.clone(),
                    },
                );
                self.lane = lane;
            } else if lane != self.lane {
                self.tunnel.flows.carrier(connection.clone());
                self.lane = lane;
            }
        }
        self.release(session);
    }

    /// Seals what releases the session can take now, at most a whole set at a time.
    fn release(&mut self, session: &mut Session) {
        while !self.owed.is_empty() {
            let batch: Vec<u64> = self
                .owed
                .iter()
                .copied()
                .take(merkur_wire::tunnel::MAX_FLOWS_PER_DELEGATION)
                .collect();
            let Some(set) = merkur_wire::tunnel::FlowSet::new(batch.clone()) else {
                return;
            };
            if !session.release_flows(&set) {
                return;
            }
            for flow in batch {
                self.owed.remove(&flow);
            }
        }
    }
}

async fn drive_session(
    (mut session, mut traversal): (Session, crate::traversal::Owner),
    daemon_id: &str,
    issuer: Arc<dyn Issuer>,
    delegate: Arc<dyn MlDsa87Signer>,
    edge_port: Option<u16>,
    mut commands: CommandReceiver,
    output: Outputs,
    tunnel: Option<Tunnel>,
) {
    let mut carried = tunnel.map(Carried::new);
    let epoch = Instant::now();
    let now_ms = move || epoch.elapsed().as_millis() as u64;
    let mut entropy = OsEntropy;
    let (tasks, mut task_events) = mpsc::channel::<Task>(16);
    let mut owned_tasks = OwnedTasks::default();
    let (carrier_events, mut inbound) = crate::carrier::InboundSender::channel();
    let mut carriers: HashMap<ConnId, Carrier> = HashMap::new();
    let mut writes = PendingWrites::default();
    let (path_changes, mut hints) = mpsc::channel::<()>(1);
    if let Some(watcher) = crate::path_hints::spawn(path_changes) {
        owned_tasks.0.insert(TaskOwner::PathWatcher, watcher);
    }
    // Dials the session still wants; one it closed while dialing is dropped
    // on arrival.
    let mut dialing: Vec<ConnId> = Vec::new();
    // Held dials waiting for the preface the session attaches them with.
    let mut prefaces: HashMap<ConnId, tokio::sync::oneshot::Sender<Vec<u8>>> = HashMap::new();

    let mut input_released = 0;
    let mut ready_lease = None;
    let mut ingress_leases: [Option<crate::credit::Lease>; 2] = [None, None];
    // Control deliveries the session does not take yet, oldest first. Each
    // keeps its ingress lease, so the control lane's credit bounds them.
    let mut held_control: VecDeque<InboundDelivery> = VecDeque::new();
    let mut issuance_refused = None;
    session.enable_native_traversal();
    session.connect(now_ms(), daemon_id, None, None, &mut entropy);
    'driver: loop {
        if output.is_closed() {
            break 'driver;
        }
        if session.is_closed() {
            // A terminal failure is definitive even while its host status waits
            // for receive credit. Refuse/wipe unpublished host commands now.
            commands.close();
            owned_tasks.abort_all();
            while let Ok(command) = commands.try_recv() {
                drop(command);
            }
        }
        traversal.synchronize(&session, &issuer);
        let mut blocked_bytes = None;
        let released = session.input_released_local();
        if released != input_released {
            let bytes = std::mem::size_of::<Delivery>();
            if let Some(lease) = ready_lease.take().or_else(|| output.try_reserve(bytes)) {
                input_released = released;
                if !output.publish(Output::InputAcknowledged(released), lease) {
                    break 'driver;
                }
            } else {
                blocked_bytes = Some(bytes);
            }
        }
        if let Some(error) = issuance_refused.take() {
            let bytes = output::error_bytes(&error);
            if let Some(lease) = ready_lease.take().or_else(|| output.try_reserve(bytes)) {
                if !output.publish(Output::IssuanceRefused(error), lease) {
                    break 'driver;
                }
            } else {
                issuance_refused = Some(error);
                blocked_bytes = Some(bytes);
            }
        }
        while let Some(Action::Close { conn }) = session.poll_close_action(now_ms()) {
            dialing.retain(|pending| *pending != conn);
            prefaces.remove(&conn);
            carriers.remove(&conn);
            writes.retire(conn);
            owned_tasks.abort(TaskOwner::Dial(conn));
        }
        // A hardware delegate signs for milliseconds: on a blocking thread,
        // while this loop keeps dialing, typing and painting.
        while let Some(request) = session.take_signature_request() {
            let (delegate, tasks) = (Arc::clone(&delegate), tasks.clone());
            let (id, randomness) = (request.id, entropy.array());
            owned_tasks.spawn(TaskOwner::Signature(id), async move {
                let signature = off_reactor(move || {
                    merkur_authorization::sign_session_delegation_proof(
                        &request.proof,
                        &*delegate,
                        randomness,
                    )
                    .ok()
                    .map(Box::new)
                })
                .await
                .flatten();
                let _ = tasks.send(Task::Signed(id, signature)).await;
            });
        }
        // A held dial that failed waits for no preface.
        prefaces.retain(|conn, _| dialing.contains(conn));
        while let Some(action) = session.poll_available_io_action() {
            match action {
                Action::RequestIssuance(request) => {
                    let (issuer, tasks) = (Arc::clone(&issuer), tasks.clone());
                    owned_tasks.spawn(TaskOwner::Issuance, async move {
                        let issued = issuer.issue(request).await;
                        let _ = tasks.send(Task::Issued(issued)).await;
                    });
                }
                Action::RequestRenewal(request) => {
                    let (issuer, tasks) = (Arc::clone(&issuer), tasks.clone());
                    owned_tasks.spawn(TaskOwner::Renewal, async move {
                        let renewed = issuer.renew(request).await;
                        let _ = tasks.send(Task::Renewed(renewed)).await;
                    });
                }
                // One renewal at a time: a resume carries the renewal.
                Action::RequestResume(request) => {
                    let (issuer, tasks) = (Arc::clone(&issuer), tasks.clone());
                    owned_tasks.spawn(TaskOwner::Resume, async move {
                        let resumed = issuer.resume(request).await;
                        drop(tasks.send(Task::Resumed(resumed)).await);
                    });
                }
                Action::Dial {
                    conn,
                    url,
                    cert_hashes,
                    preface,
                    candidate,
                    ..
                } => {
                    dialing.push(conn);
                    let url = match edge_port {
                        Some(port) => with_port(&url, port),
                        None => Some(url),
                    };
                    let preface = match preface {
                        Some(preface) => Preface::Known(preface),
                        None => {
                            let (attach, named) = tokio::sync::oneshot::channel();
                            prefaces.insert(conn, attach);
                            Preface::Held(named)
                        }
                    };
                    let (tasks, carrier_events) = (tasks.clone(), carrier_events.clone());
                    let origin = issuer.origin().to_owned();
                    owned_tasks.spawn(TaskOwner::Dial(conn), async move {
                        let dialed = match url {
                            Some(url) => {
                                Carrier::dial(
                                    conn,
                                    &url,
                                    &cert_hashes,
                                    preface,
                                    candidate,
                                    &origin,
                                    carrier_events,
                                )
                                .await
                            }
                            None => Err("edge URL has no port to replace".to_string()),
                        };
                        let _ = tasks.send(Task::Dialed(conn, dialed)).await;
                    });
                }
                Action::DialDirect {
                    conn,
                    addr,
                    cert_hash,
                    binding,
                    admission: _,
                } => {
                    dialing.push(conn);
                    let (tasks, carrier_events) = (tasks.clone(), carrier_events.clone());
                    let origin = issuer.origin().to_owned();
                    let binding = traversal.binding(binding);
                    owned_tasks.spawn(TaskOwner::Dial(conn), async move {
                        let dialed = match binding {
                            Some(binding) => {
                                Carrier::dial_direct(
                                    conn,
                                    binding,
                                    addr,
                                    cert_hash,
                                    &origin,
                                    carrier_events,
                                )
                                .await
                            }
                            None => Err("direct binding retired".to_string()),
                        };
                        let _ = tasks.send(Task::Dialed(conn, dialed)).await;
                    });
                }
                Action::SendReliable {
                    conn,
                    channel,
                    payload,
                } => {
                    if let Some(carrier) = carriers.get_mut(&conn) {
                        session.set_reliable_blocked(now_ms(), conn, channel, true);
                        match carrier.send_reliable(channel, payload) {
                            Ok(completion) => {
                                writes.insert_future(conn, channel, Box::pin(completion.written()))
                            }
                            Err(pending) => writes.insert(conn, channel, pending),
                        }
                    }
                }
                Action::SendInputDatagram {
                    conn,
                    payload,
                    top_seq,
                } => {
                    if carriers
                        .get(&conn)
                        .is_some_and(|carrier| carrier.send_datagram(&payload))
                    {
                        session.handle(
                            now_ms(),
                            Event::InputDatagramSent { conn, top_seq },
                            &mut entropy,
                        );
                    }
                }
                Action::SendDatagram { conn, payload } => {
                    if let Some(carrier) = carriers.get(&conn) {
                        carrier.send_datagram(&payload);
                    }
                }
                Action::SendProof { conn, payload } => {
                    if let Some(carrier) = carriers.get(&conn) {
                        let channel = merkur_wire::protocol::CHANNEL_SIGNALING;
                        session.set_reliable_blocked(now_ms(), conn, channel, true);
                        match carrier.send_proof(payload) {
                            Ok(completion) => {
                                writes.insert_future(conn, channel, Box::pin(completion.written()))
                            }
                            Err(pending) => writes.insert(conn, channel, pending),
                        }
                    }
                }
                Action::Preface { conn, preface } => {
                    if let Some(attach) = prefaces.remove(&conn) {
                        // A dial that already ended reports that itself; its
                        // preface then has nowhere to go.
                        attach.send(preface).unwrap_or_default();
                    }
                }
                Action::Close { conn } => {
                    dialing.retain(|pending| *pending != conn);
                    prefaces.remove(&conn);
                    carriers.remove(&conn);
                    writes.retire(conn);
                    owned_tasks.abort(TaskOwner::Dial(conn));
                }
                // A native host dials each endpoint directly; no admission
                // here is kept per network, so the address changes nothing.
                Action::ObservedPath(_) => {}
                // A native session never remembers a direct endpoint: its pairs
                // hold only for the binding that checked them.
                Action::RememberDirect(_) => {}
                _ => unreachable!("poll_io_action returned a host output"),
            }
        }

        if blocked_bytes.is_none() {
            while let Some(action) = session.peek_host_action() {
                let bytes = output::action_bytes(action);
                let Some(lease) = ready_lease.take().or_else(|| output.try_reserve(bytes)) else {
                    blocked_bytes = Some(bytes);
                    break;
                };
                let Some(action) = session.poll_host_action() else {
                    unreachable!("peeked host action");
                };
                let Some(event) = host_output(action) else {
                    unreachable!("host action");
                };
                let closed = matches!(event, Output::Status(Status::Closed(_)));
                if !output.publish(event, lease) || closed {
                    break 'driver;
                }
            }
        }

        if let Some(carried) = carried.as_mut() {
            carried.step(&mut session, &carriers);
        }

        if session.peek_host_action().is_none() {
            for lease in &mut ingress_leases {
                drop(lease.take());
            }
        }
        let deadline = session
            .next_deadline()
            .map(|at| epoch + std::time::Duration::from_millis(at));
        // The oldest held delivery the session takes now. One it does not
        // take holds back only its own connection's control records.
        let next_control = if ingress_leases[0].is_none() {
            held_control
                .iter()
                .position(|held| admits(&session, &carriers, held.inbound()))
        } else {
            None
        };
        tokio::select! {
            (conn, channel, admitted) = writes.ready(), if !writes.is_empty() => {
                if carriers.contains_key(&conn) {
                    if admitted { session.set_reliable_blocked(now_ms(), conn, channel, false); }
                    else {
                        carriers.remove(&conn);
                        session.handle(now_ms(), Event::Closed { conn, egress_budget: false }, &mut entropy);
                    }
                }
            }
            Some(event) = inbound.lifecycle.recv() => {
                let (event, _lease) = event.into_parts();
                if let Inbound::Closed { conn, .. } = &event {
                    writes.retire(*conn);
                    owned_tasks.abort(TaskOwner::Dial(*conn));
                }
                deliver(&mut session, Task::Carrier(event), now_ms(), &mut carriers, &mut dialing, &mut issuance_refused, &mut entropy);
            }
            command = commands.input.recv(), if !session.is_closed() => {
                let Some(command) = command else { break 'driver; };
                apply_command(&mut session, command, now_ms());
            },
            Some(command) = commands.pulse.recv(), if !session.is_closed() => apply_command(&mut session, command, now_ms()),
            Some(command) = commands.control.recv(), if !session.is_closed() && (!session.is_ready() || session.has_reliable_capacity(merkur_wire::protocol::CHANNEL_CTRL)) => apply_command(&mut session, command, now_ms()),
            Some(event) = inbound.pulse.recv() => {
                // Authentication admits only ACK/heartbeat pulses on these
                // datagram channels. Clock state coalesces within its fence.
                let (event, _lease) = event.into_parts();
                deliver(&mut session, Task::Carrier(event), now_ms(), &mut carriers, &mut dialing, &mut issuance_refused, &mut entropy);
            }
            Some(delivery) = inbound.control.recv() => {
                if let Inbound::FlowSegment { .. } = delivery.inbound() {
                    // A flow segment is the flows', and never the session's.
                    let (event, _lease) = delivery.into_parts();
                    if let (Inbound::FlowSegment { conn, stream }, Some(carried)) = (event, carried.as_ref())
                        && carriers.contains_key(&conn)
                    {
                        carried.tunnel.flows.intake(stream);
                    }
                } else if held_control.is_empty() && ingress_leases[0].is_none() && admits(&session, &carriers, delivery.inbound()) {
                    ingress_leases[0] = deliver_control(&mut session, delivery, now_ms(), &mut carriers, &mut dialing, &mut issuance_refused, &mut entropy);
                } else {
                    held_control.push_back(delivery);
                }
            }
            () = std::future::ready(()), if next_control.is_some() => {
                if let Some(delivery) = next_control.and_then(|index| held_control.remove(index)) {
                    ingress_leases[0] = deliver_control(&mut session, delivery, now_ms(), &mut carriers, &mut dialing, &mut issuance_refused, &mut entropy);
                }
            }
            Some(event) = inbound.display.recv(), if ingress_leases[1].is_none() => {
                let (event, lease) = event.into_parts();
                let before = session.host_actions_len();
                deliver(&mut session, Task::Carrier(event), now_ms(), &mut carriers, &mut dialing, &mut issuance_refused, &mut entropy);
                if session.host_actions_len() > before { ingress_leases[1] = Some(lease); }
            }
            Some(task) = task_events.recv(), if blocked_bytes.is_none() => {
                owned_tasks.finish(&task);
                deliver(&mut session, task, now_ms(), &mut carriers, &mut dialing, &mut issuance_refused, &mut entropy);
            }
            notice = traversal.next(), if !session.is_closed() => {
                if let Some(error) = traversal.apply(notice, &mut session, now_ms()) {
                    issuance_refused = Some(error);
                    session.handle(now_ms(), Event::AuthorizationDenied, &mut entropy);
                }
            }
            Some(flow) = async {
                match carried.as_mut() {
                    Some(carried) => carried.tunnel.releases.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                if let Some(carried) = carried.as_mut() {
                    carried.owe(flow);
                }
            }
            Some(()) = hints.recv() => {
                traversal.network_changed(&mut session);
                session.connectivity_hint(now_ms(), &mut entropy);
            },
            lease = wait_output(&output, blocked_bytes), if blocked_bytes.is_some() => {
                let Some(lease) = lease else { break 'driver; };
                ready_lease = Some(lease);
            },
            () = sleep_until(deadline) => session.handle_timeout(now_ms(), &mut entropy),
        }
    }
    traversal.quiesce();
    commands.close();
    owned_tasks.abort_all();
    task_events.close();
    drop(task_events);
    drop(tasks);
    drop(carriers);
    drop(writes);
    owned_tasks.stop().await;
    traversal.shutdown().await;
    if let Some(carried) = carried {
        carried.tunnel.flows.end();
    }
}

fn apply_command(session: &mut Session, delivery: CommandDelivery, now_ms: u64) {
    let (mut command, _lease) = delivery.into_parts();
    match &mut command {
        Command::Input {
            local_seq,
            record,
            modelled,
        } => session.send_input(now_ms, *local_seq, std::mem::take(record), *modelled),
        Command::DisplayAck { payload, durable } => {
            session.send_display_ack(now_ms, payload, *durable)
        }
        Command::SnapshotRequest => session.request_display_snapshot(now_ms),
        Command::OpenUrlAcknowledged(id) => session.acknowledge_open_url(*id),
        Command::ResyncRows { generation, rows } => {
            session.send_display_resync_rows(*generation, rows)
        }
        Command::RowHashes { generation, rows } => {
            session.send_display_row_hashes(*generation, rows)
        }
        Command::DisplayResume(resume) => session.send_display_resume(now_ms, resume),
        Command::GraphicsDemand { epoch, demands } => {
            session.graphics_demand(*epoch, std::mem::take(demands))
        }
        Command::Viewport { cols, rows, cell } => session.set_viewport(*cols, *rows, *cell),
        Command::Focused(focused) => session.set_focused(*focused),
        Command::TakeGeometry => session.take_geometry(),
        #[cfg(merkur_sim)]
        Command::Observation(frame) => {
            session.send_host_observation(frame);
        }
    }
}

async fn wait_output(output: &Outputs, bytes: Option<usize>) -> Option<crate::credit::Lease> {
    match bytes {
        Some(bytes) => output.reserve(bytes).await,
        None => std::future::pending().await,
    }
}

fn host_output(action: Action) -> Option<Output> {
    Some(match action {
        Action::Terminal {
            channel,
            datagram,
            payload,
            input,
        } => Output::Terminal {
            channel,
            datagram,
            payload,
            input,
        },
        Action::TerminalUi(effect) => Output::TerminalUi(effect),
        Action::OpenUrl { id, url } => Output::OpenUrl { id, url },
        Action::DisplayFence(fence) => Output::DisplayFence(fence),
        Action::GraphicsAsset {
            epoch,
            key,
            asset,
            bytes,
            ..
        } => Output::GraphicsAsset {
            epoch,
            key,
            asset,
            bytes,
        },
        Action::GeometryState(status) => Output::GeometryState(status),
        Action::GraphicsClock {
            monotonic_us,
            rtt_ms,
        } => Output::GraphicsClock {
            monotonic_us,
            rtt_ms,
        },
        Action::Status(status) => Output::Status(status),
        Action::RetryScheduled { failures } => Output::RetryScheduled { failures },
        Action::Path(path) => Output::Path(path),
        Action::Observation(observation) => Output::Observation(observation),
        Action::Ports(ports) => Output::Ports(ports),
        Action::Recovery { outcome, ended } => Output::Recovery { outcome, ended },
        _ => return None,
    })
}

/// `url` with its authority's port replaced; `None` when it names no port.
fn with_port(url: &str, port: u16) -> Option<String> {
    let (scheme, rest) = url.split_once("://")?;
    let (authority, path) = rest.find('/').map_or((rest, ""), |at| rest.split_at(at));
    let (host, current) = authority.rsplit_once(':')?;
    current.parse::<u16>().ok()?;
    Some(format!("{scheme}://{host}:{port}{path}"))
}

/// Runs `work` on a blocking thread; `None` when that thread panicked. The
/// network simulator runs it in place, so its result arrives at a simulated
/// instant rather than whenever a thread finishes.
async fn off_reactor<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    #[cfg(merkur_sim)]
    return Some(work());
    #[cfg(not(merkur_sim))]
    tokio::task::spawn_blocking(work).await.ok()
}

async fn sleep_until(deadline: Option<Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}

fn issuance_failure(error: &AccountError) -> Event<'static> {
    if error.authorization_denied() {
        return Event::AuthorizationDenied;
    }
    if error.plan_required() {
        return Event::PlanRequired;
    }
    match error {
        AccountError::Unreachable(_) => Event::IssuanceFailed,
        AccountError::Refused { status: 404, .. } => Event::DaemonUnlinked,
        AccountError::Refused { status, code }
            if matches!(status, 408 | 429 | 500..=599)
                || matches!(
                    code.as_str(),
                    "session_issuance_cancelled"
                        | "session_issuance_conflict"
                        | "session_issuance_expired"
                ) =>
        {
            Event::IssuanceFailed
        }
        _ => Event::Issued(None),
    }
}

/// Whether the session takes `inbound` now. A control record waits for the
/// writer its answer leaves by, which the session names for its connection.
/// One whose carrier is gone waits for nothing: `deliver` drops it as stale,
/// and its lease returns to the lane every carrier's readers share.
fn admits(session: &Session, carriers: &HashMap<ConnId, Carrier>, inbound: &Inbound) -> bool {
    let Inbound::Reliable {
        conn,
        channel: merkur_wire::protocol::CHANNEL_CTRL,
        ..
    } = inbound
    else {
        return true;
    };
    !carriers.contains_key(conn) || session.admits_control(*conn)
}

/// Hands one control delivery to the session. Its ingress lease comes back
/// while host output it produced waits to be taken.
fn deliver_control(
    session: &mut Session,
    delivery: InboundDelivery,
    now_ms: u64,
    carriers: &mut HashMap<ConnId, Carrier>,
    dialing: &mut Vec<ConnId>,
    output: &mut Option<AccountError>,
    entropy: &mut OsEntropy,
) -> Option<crate::credit::Lease> {
    let (event, lease) = delivery.into_parts();
    let before = session.host_actions_len();
    deliver(
        session,
        Task::Carrier(event),
        now_ms,
        carriers,
        dialing,
        output,
        entropy,
    );
    (session.host_actions_len() > before).then_some(lease)
}

fn deliver(
    session: &mut Session,
    task: Task,
    now_ms: u64,
    carriers: &mut HashMap<ConnId, Carrier>,
    dialing: &mut Vec<ConnId>,
    output: &mut Option<AccountError>,
    entropy: &mut OsEntropy,
) {
    match task {
        Task::Issued(Ok(issuance)) => {
            *output = None;
            session.handle(now_ms, Event::Issued(Some(issuance)), entropy)
        }
        Task::Issued(Err(error)) => {
            let event = issuance_failure(&error);
            *output = Some(error);
            session.handle(now_ms, event, entropy);
        }
        Task::Renewed(Err(error)) if error.authorization_denied() => {
            *output = Some(error);
            session.handle(now_ms, Event::AuthorizationDenied, entropy);
        }
        // The account's trial or plan ended: no renewal or resume follows.
        Task::Renewed(Err(error)) | Task::Resumed(Err(error)) if error.plan_required() => {
            *output = Some(error);
            session.handle(now_ms, Event::PlanRequired, entropy);
        }
        // Other renewal failures end only that renewal; the session decides.
        Task::Renewed(renewed) => session.handle(now_ms, Event::Renewed(renewed.ok()), entropy),
        Task::Resumed(Err(error)) if error.authorization_denied() => {
            *output = Some(error);
            session.handle(now_ms, Event::AuthorizationDenied, entropy);
        }
        Task::Resumed(resumed) => session.handle(now_ms, Event::Resumed(resumed.ok()), entropy),
        Task::Signed(id, signature) => session.signed(now_ms, id, signature.as_deref(), entropy),
        Task::Dialed(conn, dialed) => {
            let Some(index) = dialing.iter().position(|pending| *pending == conn) else {
                return;
            };
            dialing.swap_remove(index);
            match dialed {
                Ok(carrier) => {
                    let carrier = carriers.entry(conn).insert_entry(carrier).into_mut();
                    session.handle(now_ms, Event::Connected(conn), entropy);
                    carrier.activate();
                }
                Err(_) => session.handle(now_ms, Event::DialFailed(conn), entropy),
            }
        }
        Task::Carrier(inbound) => {
            let conn = match &inbound {
                Inbound::Splice(conn, _)
                | Inbound::Closed { conn, .. }
                | Inbound::Finite { conn, .. }
                | Inbound::FlowSegment { conn, .. } => *conn,
                Inbound::Reliable { conn, .. }
                | Inbound::Datagram { conn, .. }
                | Inbound::Proof { conn, .. } => *conn,
            };
            // Events from a carrier the session already closed are stale.
            if !carriers.contains_key(&conn) {
                return;
            }
            match inbound {
                // The control lane's receiver hands these to the flows before they come here.
                Inbound::FlowSegment { .. } => {}
                Inbound::Splice(conn, event) => {
                    session.handle(now_ms, Event::Splice(conn, event), entropy)
                }
                Inbound::Reliable {
                    conn,
                    source,
                    channel,
                    payload,
                } => session.handle(
                    now_ms,
                    Event::Reliable {
                        conn,
                        source,
                        channel,
                        payload: &payload,
                    },
                    entropy,
                ),
                Inbound::Datagram { conn, payload } => session.handle(
                    now_ms,
                    Event::Datagram {
                        conn,
                        payload: &payload,
                    },
                    entropy,
                ),
                Inbound::Proof { conn, payload } => session.handle(
                    now_ms,
                    Event::Proof {
                        conn,
                        payload: &payload,
                    },
                    entropy,
                ),
                Inbound::Finite { conn, stream, part } => {
                    let part = match &part {
                        Finite::Begin { channel, total } => FinitePart::Begin {
                            channel: *channel,
                            total: *total,
                        },
                        Finite::Data(bytes) => FinitePart::Data(bytes),
                        Finite::End { complete } => FinitePart::End {
                            complete: *complete,
                        },
                    };
                    session.handle(now_ms, Event::Finite { conn, stream, part }, entropy);
                }
                Inbound::Closed {
                    conn,
                    egress_budget,
                } => {
                    carriers.remove(&conn);
                    session.handle(
                        now_ms,
                        Event::Closed {
                            conn,
                            egress_budget,
                        },
                        entropy,
                    );
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::with_port;
    use super::{AccountError, Event, issuance_failure};

    #[tokio::test]
    async fn pending_writer_polling_keeps_other_writers_live_and_retirement_releases_credit() {
        let credit = crate::credit::Credit::new(2, 8);
        let writing = credit.try_reserve(8).unwrap();
        let waiting_credit = credit.clone();
        let mut pending = super::PendingWrites::default();
        pending.0.insert(
            (merkur_client::session::ConnId(1), 2),
            Box::pin(async move {
                let _lease = waiting_credit.reserve(1).await;
                true
            }),
        );
        {
            let mut ready = Box::pin(pending.ready());
            assert!(futures::poll!(&mut ready).is_pending());
        }
        pending.0.insert(
            (merkur_client::session::ConnId(2), 2),
            Box::pin(async { true }),
        );
        assert_eq!(
            pending.ready().await,
            (merkur_client::session::ConnId(2), 2, true)
        );
        assert!(!pending.is_empty());
        pending.retire(merkur_client::session::ConnId(1));
        assert!(pending.is_empty());
        drop(writing);
        let one = credit.try_reserve(4).unwrap();
        let two = credit.try_reserve(4).unwrap();
        drop((one, two));
    }

    #[test]
    fn issuance_failures_preserve_availability_and_authority_outcomes() {
        for error in [
            AccountError::Unreachable("response stream interrupted".into()),
            AccountError::Refused {
                status: 408,
                code: "request_timeout".into(),
            },
            AccountError::Refused {
                status: 429,
                code: "capacity".into(),
            },
            AccountError::Refused {
                status: 500,
                code: "internal_error".into(),
            },
            AccountError::Refused {
                status: 503,
                code: "daemon_unavailable".into(),
            },
            AccountError::Refused {
                status: 599,
                code: "unavailable".into(),
            },
            AccountError::Refused {
                status: 409,
                code: "session_issuance_cancelled".into(),
            },
            AccountError::Refused {
                status: 409,
                code: "session_issuance_conflict".into(),
            },
            AccountError::Refused {
                status: 409,
                code: "session_issuance_expired".into(),
            },
        ] {
            assert!(
                matches!(issuance_failure(&error), Event::IssuanceFailed),
                "{error:?}"
            );
        }
        for error in [
            AccountError::Invalid("session issuance"),
            AccountError::Refused {
                status: 400,
                code: "invalid_request".into(),
            },
            AccountError::Refused {
                status: 409,
                code: "invalid_contract".into(),
            },
            AccountError::Refused {
                status: 422,
                code: "invalid_request".into(),
            },
        ] {
            assert!(
                matches!(issuance_failure(&error), Event::Issued(None)),
                "{error:?}"
            );
        }
        for status in [401, 403] {
            let error = AccountError::Refused {
                status,
                code: "unauthorized".into(),
            };
            assert!(
                matches!(issuance_failure(&error), Event::AuthorizationDenied),
                "{error:?}"
            );
        }
        let error = AccountError::Refused {
            status: 404,
            code: "device_not_found".into(),
        };
        assert!(matches!(issuance_failure(&error), Event::DaemonUnlinked));
        let error = AccountError::Refused {
            status: 402,
            code: "plan_required".into(),
        };
        assert!(matches!(issuance_failure(&error), Event::PlanRequired));
    }

    #[test]
    fn only_final_authorization_refusals_terminate_session_authority() {
        for status in [401, 403] {
            assert!(
                crate::account::AccountError::Refused {
                    status,
                    code: "unauthorized".into()
                }
                .authorization_denied()
            );
        }
        for status in [400, 408, 409, 429, 500, 503] {
            assert!(
                !crate::account::AccountError::Refused {
                    status,
                    code: "unavailable".into()
                }
                .authorization_denied()
            );
        }
        assert!(!crate::account::AccountError::Unreachable("closed".into()).authorization_denied());
        assert!(!crate::account::AccountError::Invalid("response").authorization_denied());
    }

    #[test]
    fn only_the_port_of_the_edge_url_is_replaced() {
        assert_eq!(
            with_port("https://[::1]:4433", 14435).as_deref(),
            Some("https://[::1]:14435")
        );
        assert_eq!(
            with_port("https://edge.merkur.example:443/wt", 8443).as_deref(),
            Some("https://edge.merkur.example:8443/wt")
        );
        assert_eq!(with_port("https://edge.merkur.example/wt", 8443), None);
        assert_eq!(with_port("https://[::1]", 8443), None);
    }
}

#[cfg(test)]
#[path = "driver/traversal_shutdown_tests.rs"]
mod traversal_shutdown_tests;
