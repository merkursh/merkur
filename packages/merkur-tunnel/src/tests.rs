//! Two pumps over in-memory carriers: each side's intake reads a segment's header, admits it
//! under the peer session's flow keys and hands it to its pump, as the dataplane and the native
//! client do over WebTransport.

use std::future::Future;
use std::io;
use std::net::Ipv4Addr;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};

use merkur_e2e::{FlowHandle, NoiseHandshake, NoiseTransport, generate_static_keypair};
use merkur_wire::tunnel::flow::{Flow, FlowState, SegmentId, Target};
use tokio::io::{
    AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, DuplexStream, ReadBuf, duplex,
};
use tokio::sync::{Notify, mpsc, watch};

use crate::segment::{FLOW_SEGMENT_PREFIX, read_header};
use crate::{Budgets, Carrier, Inbound, Route, SegmentSink, SegmentSource, run};

/// A connection's life: killing it fails every stream at once and wakes whatever waits on
/// one, as a QUIC connection's close does.
#[derive(Default)]
struct Life {
    state: Mutex<(bool, Vec<Waker>)>,
}

impl Life {
    /// `true` once killed; otherwise `cx` is woken by the kill.
    fn killed(&self, cx: &Context<'_>) -> bool {
        let mut state = self.state.lock().unwrap();
        if state.0 {
            return true;
        }
        if !state.1.iter().any(|waker| waker.will_wake(cx.waker())) {
            state.1.push(cx.waker().clone());
        }
        false
    }

    fn is_alive(&self) -> bool {
        !self.state.lock().unwrap().0
    }

    fn kill(&self) {
        let wakers = {
            let mut state = self.state.lock().unwrap();
            state.0 = true;
            std::mem::take(&mut state.1)
        };
        for waker in wakers {
            waker.wake();
        }
    }
}

/// One end of an in-memory connection: its streams fail together once it is killed.
#[derive(Clone)]
struct MemCarrier {
    streams: mpsc::UnboundedSender<MemSource>,
    alive: Arc<Life>,
    /// What each stream buffers before a write waits for its reader.
    capacity: usize,
}

impl MemCarrier {
    fn kill(&self) {
        self.alive.kill();
    }
}

struct MemSink {
    stream: DuplexStream,
    alive: Arc<Life>,
    stopped: Arc<(AtomicBool, Notify)>,
}

struct MemSource {
    stream: DuplexStream,
    alive: Arc<Life>,
    stopped: Arc<(AtomicBool, Notify)>,
}

fn dead() -> io::Error {
    io::Error::new(io::ErrorKind::ConnectionAborted, "carrier killed")
}

impl AsyncWrite for MemSink {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        if self.alive.killed(cx) || self.stopped.0.load(Ordering::Acquire) {
            return Poll::Ready(Err(dead()));
        }
        Pin::new(&mut self.stream).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_shutdown(cx)
    }
}

impl SegmentSink for MemSink {
    async fn stopped(&mut self) {
        loop {
            let notified = self.stopped.1.notified();
            if self.stopped.0.load(Ordering::Acquire) {
                return;
            }
            notified.await;
        }
    }

    fn reset(&mut self) {
        self.stopped.0.store(true, Ordering::Release);
    }
}

impl AsyncRead for MemSource {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if self.alive.killed(cx) {
            return Poll::Ready(Err(dead()));
        }
        Pin::new(&mut self.stream).poll_read(cx, buf)
    }
}

impl SegmentSource for MemSource {
    fn stop(&mut self) {
        self.stopped.0.store(true, Ordering::Release);
        self.stopped.1.notify_waiters();
    }
}

impl Carrier for MemCarrier {
    type Sink = MemSink;

    fn open(&self) -> impl Future<Output = io::Result<MemSink>> + Send {
        let carrier = self.clone();
        async move {
            if !carrier.alive.is_alive() {
                return Err(dead());
            }
            let (near, far) = duplex(carrier.capacity);
            let stopped = Arc::new((AtomicBool::new(false), Notify::new()));
            carrier
                .streams
                .send(MemSource {
                    stream: far,
                    alive: Arc::clone(&carrier.alive),
                    stopped: Arc::clone(&stopped),
                })
                .map_err(|_closed| dead())?;
            Ok(MemSink {
                stream: near,
                alive: carrier.alive,
                stopped,
            })
        }
    }

    fn window(&self) -> u32 {
        1 << 20
    }

    fn same(&self, other: &Self) -> bool {
        self.streams.same_channel(&other.streams)
    }
}

/// A connection: each side's carrier, and the streams each side accepts.
/// One side of a connection: the carrier it opens on, and the streams it accepts.
type Side = (MemCarrier, mpsc::UnboundedReceiver<MemSource>);
/// A daemon intake's route to follow: the newest segment's carrier becomes it.
type Follow = (
    watch::Sender<Option<Route<MemCarrier>>>,
    FlowHandle,
    MemCarrier,
);

fn connection() -> (Side, Side) {
    connection_buffering(256 * 1024)
}

/// A connection whose streams each buffer `capacity` bytes.
fn connection_buffering(capacity: usize) -> (Side, Side) {
    let alive = Arc::new(Life::default());
    let (to_daemon, at_daemon) = mpsc::unbounded_channel();
    let (to_client, at_client) = mpsc::unbounded_channel();
    (
        (
            MemCarrier {
                streams: to_daemon,
                alive: Arc::clone(&alive),
                capacity,
            },
            at_client,
        ),
        (
            MemCarrier {
                streams: to_client,
                alive,
                capacity,
            },
            at_daemon,
        ),
    )
}

fn sessions() -> (NoiseTransport, NoiseTransport) {
    let (client_key, _) = generate_static_keypair().unwrap();
    let (daemon_key, _) = generate_static_keypair().unwrap();
    let mut client = NoiseHandshake::new_initiator(&client_key, &[7; 32], b"tunnel-test").unwrap();
    let mut daemon = NoiseHandshake::new_responder(&daemon_key, &[7; 32], b"tunnel-test").unwrap();
    daemon
        .read_message(&client.write_message(b"").unwrap())
        .unwrap();
    client
        .read_message(&daemon.write_message(b"").unwrap())
        .unwrap();
    daemon
        .read_message(&client.write_message(b"").unwrap())
        .unwrap();
    (
        client.into_transport().unwrap(),
        daemon.into_transport().unwrap(),
    )
}

/// Admits every segment `accepted` delivers under `keys` and hands it to `inbound`; with
/// `follow`, the newest segment's carrier becomes the route, as a daemon's does.
fn intake(
    mut accepted: mpsc::UnboundedReceiver<MemSource>,
    keys: FlowHandle,
    inbound: mpsc::Sender<Inbound<MemSource>>,
    follow: Option<Follow>,
) {
    tokio::spawn(async move {
        let mut newest = 0;
        while let Some(mut source) = accepted.recv().await {
            let mut prefix = [0];
            if source.read_exact(&mut prefix).await.is_err() || prefix != [FLOW_SEGMENT_PREFIX] {
                continue;
            }
            let Ok(header) = read_header(&mut source).await else {
                continue;
            };
            let Ok((opener, offset)) = keys.opener(header.flow, header.segment, &header.first)
            else {
                continue;
            };
            if let Some((route, flows, carrier)) = &follow
                && header.segment > newest
            {
                newest = header.segment;
                route.send_replace(Some(Route {
                    flows: flows.clone(),
                    carrier: carrier.clone(),
                }));
            }
            let segment = Inbound {
                segment: SegmentId {
                    session: 0,
                    number: header.segment,
                },
                opener,
                offset,
                source,
                opened: None,
            };
            if inbound.send(segment).await.is_err() {
                return;
            }
        }
    });
}

/// The daemon's application: echoes everything back, then ends.
fn echo(mut local: DuplexStream) {
    tokio::spawn(async move {
        let mut buffer = vec![0; 64 * 1024];
        loop {
            match local.read(&mut buffer).await {
                Ok(0) | Err(_) => break,
                Ok(read) => {
                    if local.write_all(&buffer[..read]).await.is_err() {
                        break;
                    }
                }
            }
        }
        let _ended = local.shutdown().await;
    });
}

const FLOW: u64 = (7 << 32) | 1;

struct Ends {
    budgets: Budgets,
    client: tokio::task::JoinHandle<Flow>,
    daemon: tokio::task::JoinHandle<Flow>,
    application: DuplexStream,
    client_route: watch::Sender<Option<Route<MemCarrier>>>,
    client_keys: FlowHandle,
    daemon_keys: FlowHandle,
    daemon_inbound: mpsc::Sender<Inbound<MemSource>>,
    client_inbound: mpsc::Sender<Inbound<MemSource>>,
    daemon_route: watch::Sender<Option<Route<MemCarrier>>>,
    /// Hangs up the client's application.
    hangup: tokio::sync::oneshot::Sender<()>,
    _sessions: (NoiseTransport, NoiseTransport),
}

impl Ends {
    /// Carry the flow over a new connection, as a client does after a carrier change.
    fn connect(&self) -> MemCarrier {
        let ((client_carrier, at_client), (daemon_carrier, at_daemon)) = connection();
        intake(
            at_daemon,
            self.daemon_keys.clone(),
            self.daemon_inbound.clone(),
            Some((
                self.daemon_route.clone(),
                self.daemon_keys.clone(),
                daemon_carrier,
            )),
        );
        intake(
            at_client,
            self.client_keys.clone(),
            self.client_inbound.clone(),
            None,
        );
        self.client_route.send_replace(Some(Route {
            flows: self.client_keys.clone(),
            carrier: client_carrier.clone(),
        }));
        client_carrier
    }
}

fn start() -> Ends {
    start_with(echo)
}

/// The two ends of one flow, the daemon's local socket handed to `target`.
fn start_with(target: impl FnOnce(DuplexStream)) -> Ends {
    let (client_session, daemon_session) = sessions();
    let (client_keys, daemon_keys) = (client_session.flows(), daemon_session.flows());
    let (application, client_local) = duplex(256 * 1024);
    let (daemon_local, daemon_target) = duplex(256 * 1024);
    target(daemon_target);
    let (client_inbound, mut client_segments) = mpsc::channel(8);
    let (daemon_inbound, mut daemon_segments) = mpsc::channel(8);
    let (client_route, mut client_routes) = watch::channel(None);
    let (daemon_route, mut daemon_routes) = watch::channel(None);
    let flow = Flow::open(Target::Connect {
        address: Ipv4Addr::LOCALHOST.into(),
        port: 5173,
    });
    // Both ends share one set of budgets here, as every flow of one end does.
    let budgets = Budgets::new(4 << 20, 8 << 20);
    let (hangup, hung_up) = tokio::sync::oneshot::channel();
    let client = {
        let budgets = budgets.clone();
        tokio::spawn(async move {
            let (mut local_read, mut local_write) = tokio::io::split(client_local);
            // Only a sent hangup hangs up: a test that never sends one keeps its application.
            let mut hangup = Box::pin(async move {
                if hung_up.await.is_err() {
                    std::future::pending::<()>().await;
                }
            });
            run(
                FLOW,
                flow,
                (&mut local_read, &mut local_write, &mut hangup),
                &mut client_segments,
                &mut client_routes,
                &budgets,
            )
            .await
        })
    };
    let daemon = {
        let budgets = budgets.clone();
        tokio::spawn(async move {
            let (mut local_read, mut local_write) = tokio::io::split(daemon_local);
            run(
                FLOW,
                Flow::accept(),
                (
                    &mut local_read,
                    &mut local_write,
                    &mut std::future::pending(),
                ),
                &mut daemon_segments,
                &mut daemon_routes,
                &budgets,
            )
            .await
        })
    };
    Ends {
        budgets,
        client,
        daemon,
        application,
        client_route,
        client_keys,
        daemon_keys,
        daemon_inbound,
        client_inbound,
        daemon_route,
        hangup,
        _sessions: (client_session, daemon_session),
    }
}

fn payload(length: usize) -> Vec<u8> {
    (0..length)
        .map(|i| u8::try_from(i % 251).unwrap())
        .collect()
}

async fn exchange(application: DuplexStream, sent: Vec<u8>) -> Vec<u8> {
    let (mut read, mut write) = tokio::io::split(application);
    let writer = tokio::spawn(async move {
        write.write_all(&sent).await.unwrap();
        write.shutdown().await.unwrap();
    });
    let mut echoed = Vec::new();
    read.read_to_end(&mut echoed).await.unwrap();
    writer.await.unwrap();
    echoed
}

#[tokio::test]
async fn a_flow_echoes_through_its_segments_and_completes_on_both_ends() {
    let ends = start();
    ends.connect();
    let sent = payload(1_500_000);
    let echoed = exchange(ends.application, sent.clone()).await;
    assert!(echoed == sent, "the echo differs");
    assert_eq!(ends.client.await.unwrap().state(), FlowState::Complete);
    assert_eq!(ends.daemon.await.unwrap().state(), FlowState::Complete);
    assert_eq!(
        ends.budgets.retained().used(),
        0,
        "a finished flow keeps nothing"
    );
    assert_eq!(
        ends.budgets.received().used(),
        0,
        "a finished flow grants nothing"
    );
}

#[tokio::test]
async fn an_application_that_hangs_up_before_the_daemons_end_resets_the_flow() {
    // A target that takes everything and never ends: a command that outlives its client.
    let ends = start_with(|target| {
        tokio::spawn(async move {
            let mut target = target;
            let mut taken = Vec::new();
            let _ended = target.read_to_end(&mut taken).await;
            std::future::pending::<()>().await;
        });
    });
    ends.connect();
    let (_read, mut write) = tokio::io::split(ends.application);
    write.write_all(b"input").await.unwrap();
    write.shutdown().await.unwrap();
    ends.hangup.send(()).unwrap();
    assert!(matches!(
        ends.client.await.unwrap().state(),
        FlowState::Reset(_)
    ));
    assert!(matches!(
        ends.daemon.await.unwrap().state(),
        FlowState::Reset(_)
    ));
}

#[tokio::test]
async fn a_hangup_after_the_daemons_end_is_the_flows_clean_end() {
    let ends = start();
    ends.connect();
    let sent = payload(10_000);
    assert!(exchange(ends.application, sent.clone()).await == sent);
    // The run may have finished already, and taken its hangup with it.
    let _gone = ends.hangup.send(());
    assert_eq!(ends.client.await.unwrap().state(), FlowState::Complete);
    assert_eq!(ends.daemon.await.unwrap().state(), FlowState::Complete);
}

#[tokio::test]
async fn a_flow_whose_carrier_dies_resumes_on_the_next_one_and_each_byte_arrives_once() {
    let mut ends = start();
    let first = ends.connect();
    let sent = payload(3_000_000);
    let (mut read, mut write) = tokio::io::split(ends.application);
    let writer = {
        let sent = sent.clone();
        tokio::spawn(async move {
            write.write_all(&sent).await.unwrap();
            write.shutdown().await.unwrap();
        })
    };
    let mut echoed = vec![0; 500_000];
    read.read_exact(&mut echoed).await.unwrap();
    first.kill();
    ends.application = duplex(1).0;
    let _second = ends.connect();
    read.read_to_end(&mut echoed).await.unwrap();
    writer.await.unwrap();
    assert!(echoed == sent, "the resumed echo differs");
    assert_eq!(ends.client.await.unwrap().state(), FlowState::Complete);
    assert_eq!(ends.daemon.await.unwrap().state(), FlowState::Complete);
    assert_eq!(
        ends.budgets.retained().used(),
        0,
        "a finished flow keeps nothing"
    );
    assert_eq!(
        ends.budgets.received().used(),
        0,
        "a finished flow grants nothing"
    );
}

#[tokio::test]
async fn a_flow_reset_while_its_local_reads_wait_gives_back_every_budget_byte() {
    // The target takes one read and goes, so the daemon's next local write fails.
    let ends = start_with(|mut target| {
        tokio::spawn(async move {
            let mut first = [0; 1];
            let _read = target.read(&mut first).await;
        });
    });
    ends.connect();
    let (_reading, mut writing) = tokio::io::split(ends.application);
    // Within the local buffer, so the write completes; the application then stays open and
    // idle, and the client's local read waits.
    writing.write_all(&payload(100_000)).await.unwrap();
    assert_eq!(
        ends.daemon.await.unwrap().state(),
        FlowState::Reset(merkur_wire::tunnel::flow::ResetCode::Aborted)
    );
    assert_eq!(
        ends.client.await.unwrap().state(),
        FlowState::Reset(merkur_wire::tunnel::flow::ResetCode::Aborted)
    );
    assert_eq!(ends.budgets.retained().used(), 0, "a reservation leaked");
    assert_eq!(ends.budgets.received().used(), 0, "a grant leaked");
    drop(writing);
}

#[tokio::test]
async fn a_finished_flow_run_again_resends_its_reset_on_one_segment() {
    let (client_session, daemon_session) = sessions();
    let mut flow = Flow::accept();
    flow.reset(merkur_wire::tunnel::flow::ResetCode::Refused);
    let mut lost = Vec::new();
    while flow.next_plaintext(&mut lost) {}
    assert!(
        !flow.has_output(),
        "its RESET went out on a segment that died"
    );
    let ((_client_carrier, mut at_client), (daemon_carrier, _at_daemon)) = connection();
    let (_inbound, mut segments) = mpsc::channel::<Inbound<MemSource>>(1);
    let (_route, mut routes) = watch::channel(Some(Route {
        flows: daemon_session.flows(),
        carrier: daemon_carrier,
    }));
    let budgets = Budgets::new(1 << 20, 1 << 20);
    let (local, _peer) = duplex(64);
    let (mut local_read, mut local_write) = tokio::io::split(local);
    let flow = run(
        FLOW,
        flow,
        (
            &mut local_read,
            &mut local_write,
            &mut std::future::pending(),
        ),
        &mut segments,
        &mut routes,
        &budgets,
    )
    .await;
    assert_eq!(
        flow.state(),
        FlowState::Reset(merkur_wire::tunnel::flow::ResetCode::Refused)
    );
    let mut source = at_client
        .try_recv()
        .expect("the run opened one segment before it returned");
    let mut prefix = [0];
    source.read_exact(&mut prefix).await.unwrap();
    let header = read_header(&mut source).await.unwrap();
    let (mut opener, _offset) = client_session
        .flows()
        .opener(header.flow, header.segment, &header.first)
        .unwrap();
    let mut record = Vec::new();
    assert!(
        crate::segment::read_record(&mut source, &mut record)
            .await
            .unwrap()
    );
    let mut plaintext = vec![0; record.len()];
    let length = opener.open_into(&record, &mut plaintext).unwrap();
    assert_eq!(
        &plaintext[..length],
        [0x11, 0, 4, 0, 0, 0, 1],
        "RESET, refused"
    );
    assert_eq!(budgets.retained().used() + budgets.received().used(), 0);
}

#[tokio::test]
async fn a_writer_stuck_on_a_blackholed_carrier_moves_to_a_new_route() {
    let mut ends = start();
    // A carrier whose far side never reads: the client's writes park once its buffer fills.
    let ((blackhole, _unread_at_client), (_daemon_side, _unread_at_daemon)) = connection();
    ends.client_route.send_replace(Some(Route {
        flows: ends.client_keys.clone(),
        carrier: blackhole,
    }));
    let sent = payload(2_000_000);
    let (mut read, mut write) = tokio::io::split(ends.application);
    let writer = {
        let sent = sent.clone();
        tokio::spawn(async move {
            write.write_all(&sent).await.unwrap();
            write.shutdown().await.unwrap();
        })
    };
    tokio::task::yield_now().await;
    ends.application = duplex(1).0;
    ends.connect();
    let mut echoed = Vec::new();
    read.read_to_end(&mut echoed).await.unwrap();
    writer.await.unwrap();
    assert!(echoed == sent, "the echo after the reroute differs");
    assert_eq!(ends.client.await.unwrap().state(), FlowState::Complete);
    assert_eq!(ends.daemon.await.unwrap().state(), FlowState::Complete);
}

#[tokio::test]
async fn a_last_reset_cut_short_by_a_new_route_is_sent_on_the_next_segment() {
    let (client_session, daemon_session) = sessions();
    let mut flow = Flow::accept();
    flow.reset(merkur_wire::tunnel::flow::ResetCode::Refused);
    let mut lost = Vec::new();
    while flow.next_plaintext(&mut lost) {}
    // The first carrier takes the 43-byte header and part of the RESET record, then waits on a
    // reader that never comes: the RESET is out of the flow and stuck.
    let ((_blackhole_client, _unread), (blackhole, _unused)) = connection_buffering(50);
    let ((_good_client, mut at_client), (good, _at_daemon)) = connection();
    let (_inbound, mut segments) = mpsc::channel::<Inbound<MemSource>>(1);
    let (route, mut routes) = watch::channel(Some(Route {
        flows: daemon_session.flows(),
        carrier: blackhole,
    }));
    let budgets = Budgets::new(1 << 20, 1 << 20);
    let (local, _peer) = duplex(64);
    let running = {
        let budgets = budgets.clone();
        tokio::spawn(async move {
            let (mut local_read, mut local_write) = tokio::io::split(local);
            run(
                FLOW,
                flow,
                (
                    &mut local_read,
                    &mut local_write,
                    &mut std::future::pending(),
                ),
                &mut segments,
                &mut routes,
                &budgets,
            )
            .await
        })
    };
    tokio::task::yield_now().await;
    route.send_replace(Some(Route {
        flows: daemon_session.flows(),
        carrier: good,
    }));
    let flow = running.await.unwrap();
    assert_eq!(
        flow.state(),
        FlowState::Reset(merkur_wire::tunnel::flow::ResetCode::Refused)
    );
    let mut source = at_client
        .try_recv()
        .expect("the reroute owed the peer a segment");
    let mut prefix = [0];
    source.read_exact(&mut prefix).await.unwrap();
    let header = read_header(&mut source).await.unwrap();
    let (mut opener, _offset) = client_session
        .flows()
        .opener(header.flow, header.segment, &header.first)
        .unwrap();
    let mut record = Vec::new();
    assert!(
        crate::segment::read_record(&mut source, &mut record)
            .await
            .unwrap()
    );
    let mut plaintext = vec![0; record.len()];
    let length = opener.open_into(&record, &mut plaintext).unwrap();
    assert_eq!(
        &plaintext[..length],
        [0x11, 0, 4, 0, 0, 0, 1],
        "RESET, refused"
    );
}

mod hub {
    //! The daemon's hub over in-memory carriers, a client's pumps on the other side.

    use std::collections::HashMap;
    use std::net::Ipv4Addr;
    use std::sync::{Arc, Mutex};

    use merkur_e2e::{FlowHandle, NoiseTransport};
    use merkur_wire::tunnel::FlowSet;
    use merkur_wire::tunnel::flow::{Flow, FlowState, ResetCode, SegmentId, Target};
    use tokio::io::{AsyncReadExt, DuplexStream, ReadHalf, WriteHalf, duplex};
    use tokio::sync::{mpsc, watch};
    use tokio::task::JoinHandle;

    use super::{MemCarrier, MemSource, connection, echo, exchange, payload, sessions};
    use crate::daemon::{Connector, Hub};
    use crate::segment::{FLOW_SEGMENT_PREFIX, read_header};
    use crate::{Budgets, Inbound, Route, run};

    /// Each flow reaches an echo of its own; with `refuse` every target is unreachable. Each
    /// close is recorded: `true` for a clean one, `false` for an abort.
    #[derive(Clone)]
    struct Echoes {
        refuse: bool,
        closes: Arc<Mutex<Vec<bool>>>,
    }

    impl Connector for Echoes {
        type Read = ReadHalf<DuplexStream>;
        type Write = WriteHalf<DuplexStream>;

        async fn connect(&self, _target: Target) -> Result<(Self::Read, Self::Write), ResetCode> {
            if self.refuse {
                return Err(ResetCode::Refused);
            }
            let (local, target) = duplex(256 * 1024);
            echo(target);
            Ok(tokio::io::split(local))
        }

        fn close(&self, _local: (Self::Read, Self::Write), clean: bool) {
            self.closes.lock().unwrap().push(clean);
        }
    }

    type DaemonHub = Hub<MemCarrier, MemSource, Echoes>;
    type Flows = Arc<Mutex<HashMap<u64, mpsc::Sender<Inbound<MemSource>>>>>;

    const DELEGATION: &str = "delegation";

    /// The client's side of one tunnel session: its keys, its carrier to the daemon, and its
    /// flows by id, to which its intake hands every daemon segment.
    struct Client {
        keys: FlowHandle,
        carrier: MemCarrier,
        flows: Flows,
        budgets: Budgets,
        _sessions: (NoiseTransport, NoiseTransport),
    }

    /// Authenticates a tunnel session of `DELEGATION` as `node` at `hub`, over a new
    /// connection whose daemon side hands every flow segment to the hub.
    fn session(hub: &DaemonHub, node: &str) -> (Client, crate::daemon::Authenticated) {
        let (client_session, daemon_session) = sessions();
        let authenticated =
            hub.authenticate(node.into(), DELEGATION.into(), daemon_session.flows());
        let ((client_carrier, mut at_client), (daemon_carrier, mut at_daemon)) = connection();
        let daemon = hub.clone();
        let node: Arc<str> = node.into();
        tokio::spawn(async move {
            while let Some(mut source) = at_daemon.recv().await {
                let mut prefix = [0];
                if source.read_exact(&mut prefix).await.is_ok() && prefix == [FLOW_SEGMENT_PREFIX] {
                    daemon.intake(Arc::clone(&node), daemon_carrier.clone(), source);
                }
            }
        });
        let flows: Flows = Arc::default();
        let keys = client_session.flows();
        {
            let (flows, keys) = (Arc::clone(&flows), keys.clone());
            tokio::spawn(async move {
                while let Some(mut source) = at_client.recv().await {
                    let mut prefix = [0];
                    if source.read_exact(&mut prefix).await.is_err() {
                        continue;
                    }
                    let Ok(header) = read_header(&mut source).await else {
                        continue;
                    };
                    let Ok((opener, offset)) =
                        keys.opener(header.flow, header.segment, &header.first)
                    else {
                        continue;
                    };
                    let flow = flows.lock().unwrap().get(&header.flow).cloned();
                    if let Some(flow) = flow {
                        let segment = Inbound {
                            segment: SegmentId {
                                session: 0,
                                number: header.segment,
                            },
                            opener,
                            offset,
                            source,
                            opened: None,
                        };
                        let _gone = flow.send(segment).await;
                    }
                }
            });
        }
        let client = Client {
            keys,
            carrier: client_carrier,
            flows,
            budgets: Budgets::new(8 << 20, 16 << 20),
            _sessions: (client_session, daemon_session),
        };
        (client, authenticated)
    }

    /// Runs client flow `id` over `client`: its task, its application socket and the sender of
    /// its route.
    fn open(
        client: &Client,
        id: u64,
    ) -> (
        JoinHandle<Flow>,
        DuplexStream,
        watch::Sender<Option<Route<MemCarrier>>>,
    ) {
        let (application, local) = duplex(256 * 1024);
        let (inbound, mut segments) = mpsc::channel(8);
        client.flows.lock().unwrap().insert(id, inbound);
        let (routes, mut route) = watch::channel(Some(Route {
            flows: client.keys.clone(),
            carrier: client.carrier.clone(),
        }));
        let budgets = client.budgets.clone();
        let flow = Flow::open(Target::Connect {
            address: Ipv4Addr::LOCALHOST.into(),
            port: 80,
        });
        let task = tokio::spawn(async move {
            let (mut local_read, mut local_write) = tokio::io::split(local);
            run(
                id,
                flow,
                (
                    &mut local_read,
                    &mut local_write,
                    &mut std::future::pending(),
                ),
                &mut segments,
                &mut route,
                &budgets,
            )
            .await
        });
        (task, application, routes)
    }

    fn hub(refuse: bool) -> DaemonHub {
        hub_closing(refuse).0
    }

    /// A hub, and the record of how its targets were closed.
    fn hub_closing(refuse: bool) -> (DaemonHub, Arc<Mutex<Vec<bool>>>) {
        let closes = Arc::<Mutex<Vec<bool>>>::default();
        let echoes = Echoes {
            refuse,
            closes: Arc::clone(&closes),
        };
        (Hub::new(Budgets::new(8 << 20, 16 << 20), echoes), closes)
    }

    #[tokio::test]
    async fn a_flow_through_the_hub_echoes_completes_and_is_held_until_released() {
        let (hub, closes) = hub_closing(false);
        let (client, ready) = session(&hub, "node");
        assert!(ready.superseded.is_empty() && ready.ready.held.flows().is_empty());
        let (task, application, _route) = open(&client, 7);
        let sent = payload(700_000);
        assert!(exchange(application, sent.clone()).await == sent);
        assert_eq!(task.await.unwrap().state(), FlowState::Complete);
        assert_eq!(
            hub.held(DELEGATION).flows(),
            [7],
            "held until the client releases it"
        );
        hub.release("node", &FlowSet::new(vec![7, 99]).unwrap());
        assert!(
            hub.held(DELEGATION).flows().is_empty(),
            "an unknown id is ignored"
        );
        assert_eq!(
            *closes.lock().unwrap(),
            [true],
            "a complete flow closes its target cleanly"
        );
    }

    #[tokio::test]
    async fn an_open_flow_released_aborts_its_target_rather_than_ending_it() {
        let (hub, closes) = hub_closing(false);
        let (client, _ready) = session(&hub, "node");
        let (_task, application, _route) = open(&client, 7);
        let (_reading, mut writing) = tokio::io::split(application);
        tokio::io::AsyncWriteExt::write_all(&mut writing, b"half a request")
            .await
            .unwrap();
        while hub.held(DELEGATION).flows().is_empty() {
            tokio::task::yield_now().await;
        }
        hub.release("node", &FlowSet::new(vec![7]).unwrap());
        while closes.lock().unwrap().is_empty() {
            tokio::task::yield_now().await;
        }
        assert_eq!(
            *closes.lock().unwrap(),
            [false],
            "a cut-short flow is no clean end"
        );
    }

    #[tokio::test]
    async fn flows_opened_together_are_both_created_whatever_order_they_arrive_in() {
        let hub = hub(false);
        let (client, _ready) = session(&hub, "node");
        // The later id opens first, so its genesis arrives first.
        let (later, later_application, _later_route) = open(&client, 12);
        tokio::task::yield_now().await;
        let (earlier, earlier_application, _earlier_route) = open(&client, 11);
        let (a, b) = tokio::join!(
            exchange(later_application, payload(50_000)),
            exchange(earlier_application, payload(60_000)),
        );
        assert_eq!((a.len(), b.len()), (50_000, 60_000));
        assert_eq!(later.await.unwrap().state(), FlowState::Complete);
        assert_eq!(earlier.await.unwrap().state(), FlowState::Complete);
        assert_eq!(hub.held(DELEGATION).flows(), [11, 12]);
    }

    #[tokio::test]
    async fn a_released_flows_successor_is_answered_as_unknown() {
        let hub = hub(false);
        let (client, _ready) = session(&hub, "node");
        let (task, application, route) = open(&client, 7);
        let (_reading, mut writing) = tokio::io::split(application);
        tokio::io::AsyncWriteExt::write_all(&mut writing, b"held open")
            .await
            .unwrap();
        while hub.held(DELEGATION).flows().is_empty() {
            tokio::task::yield_now().await;
        }
        hub.release("node", &FlowSet::new(vec![7]).unwrap());
        // The client moves the flow to a new segment, which the daemon no longer holds.
        route.send_modify(|_| {});
        assert_eq!(
            task.await.unwrap().state(),
            FlowState::Reset(ResetCode::UnknownFlow)
        );
        drop(writing);
    }

    #[tokio::test]
    async fn a_superseded_sessions_genesis_creates_nothing() {
        let hub = hub(false);
        let (earlier, _ready) = session(&hub, "earlier");
        let (_later, ready) = session(&hub, "later");
        assert_eq!(ready.superseded, [Arc::<str>::from("earlier")]);
        let (task, application, route) = open(&earlier, 7);
        let (_reading, _writing) = tokio::io::split(application);
        // The earlier session's keys no longer admit anything: its segments are stopped
        // unanswered, and the daemon retires that session, telling its client it was superseded.
        for _ in 0..200 {
            tokio::task::yield_now().await;
        }
        assert!(hub.held(DELEGATION).flows().is_empty());
        drop(route);
        assert_eq!(
            task.await.unwrap().state(),
            FlowState::Open,
            "it ends where it stood"
        );
    }

    #[tokio::test]
    async fn a_reset_for_a_flow_the_daemon_does_not_hold_is_never_answered() {
        use crate::Carrier;
        use merkur_e2e::{FLOW_START_RECORD_BYTES, FLOW_TAG_BYTES};
        use tokio::io::AsyncWriteExt;
        let hub = hub(false);
        let (client, _ready) = session(&hub, "node");
        // Any daemon segment for flow 9 would land here.
        let (answers, mut answered) = mpsc::channel(1);
        client.flows.lock().unwrap().insert(9, answers);
        let mut sealer = client.keys.sealer(9).unwrap();
        let mut first = [0; FLOW_START_RECORD_BYTES];
        sealer.seal_start(0, &mut first).unwrap();
        let mut reset = Vec::new();
        merkur_wire::tunnel::flow::reset_record(ResetCode::Aborted, &mut reset);
        let mut record = vec![0; 2 + reset.len() + FLOW_TAG_BYTES];
        let written = sealer.seal_into(&reset, &mut record[2..]).unwrap();
        record[..2].copy_from_slice(&u16::try_from(written).unwrap().to_be_bytes());
        let mut sink = client.carrier.open().await.unwrap();
        sink.write_all(&crate::segment::encode_header(9, sealer.segment(), &first))
            .await
            .unwrap();
        sink.write_all(&record).await.unwrap();
        sink.shutdown().await.unwrap();
        for _ in 0..200 {
            tokio::task::yield_now().await;
        }
        assert!(answered.try_recv().is_err(), "a RESET was answered");
        assert!(hub.held(DELEGATION).flows().is_empty());
    }

    #[tokio::test]
    async fn a_superseded_session_releases_none_of_its_successors_flows() {
        let hub = hub(false);
        let (_earlier, _ready) = session(&hub, "earlier");
        let (later, _ready) = session(&hub, "later");
        let (task, application, _route) = open(&later, 7);
        assert_eq!(exchange(application, payload(1000)).await.len(), 1000);
        task.await.unwrap();
        hub.release("earlier", &FlowSet::new(vec![7]).unwrap());
        assert_eq!(
            hub.held(DELEGATION).flows(),
            [7],
            "the superseded node released it"
        );
        hub.release("later", &FlowSet::new(vec![7]).unwrap());
        assert!(hub.held(DELEGATION).flows().is_empty());
    }

    #[tokio::test]
    async fn a_target_that_cannot_be_reached_is_refused() {
        let hub = hub(true);
        let (client, _ready) = session(&hub, "node");
        let (task, application, _route) = open(&client, 7);
        let (_reading, _writing) = tokio::io::split(application);
        assert_eq!(
            task.await.unwrap().state(),
            FlowState::Reset(ResetCode::Refused)
        );
        assert_eq!(
            hub.held(DELEGATION).flows(),
            [7],
            "a refused flow is held too"
        );
    }

    #[tokio::test]
    async fn tunnel_ready_names_what_the_daemon_holds_and_its_highest_id() {
        let hub = hub(false);
        let (client, _ready) = session(&hub, "node");
        let (task, application, _route) = open(&client, 41);
        assert_eq!(exchange(application, payload(1000)).await.len(), 1000);
        task.await.unwrap();
        let (_again, ready) = session(&hub, "node-after-reauth");
        assert_eq!(ready.ready.highest, 41);
        assert_eq!(ready.ready.held.flows(), [41]);
        assert_eq!(ready.superseded, [Arc::<str>::from("node")]);
    }
}

mod client {
    //! A client's flow table against the daemon's hub, across re-authentications.

    use std::net::Ipv4Addr;
    use std::sync::{Arc, Mutex};

    use merkur_e2e::NoiseTransport;
    use merkur_wire::tunnel::FlowSet;
    use merkur_wire::tunnel::flow::{FlowState, ResetCode, Target};
    use tokio::io::{
        AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, DuplexStream, ReadHalf, WriteHalf,
        duplex,
    };
    use tokio::sync::mpsc;

    use super::{MemCarrier, MemSource, connection, echo, payload, sessions};
    use crate::client::{Flows, Local};
    use crate::daemon::{Connector, Hub};
    use crate::segment::FLOW_SEGMENT_PREFIX;
    use crate::{Budgets, Route};

    #[derive(Clone)]
    struct Echoes;

    impl Connector for Echoes {
        type Read = ReadHalf<DuplexStream>;
        type Write = WriteHalf<DuplexStream>;

        async fn connect(&self, _target: Target) -> Result<(Self::Read, Self::Write), ResetCode> {
            let (local, target) = duplex(256 * 1024);
            echo(target);
            Ok(tokio::io::split(local))
        }

        fn close(&self, _local: (Self::Read, Self::Write), _clean: bool) {}
    }

    /// The application's end, recording how it was closed.
    struct Application {
        read: ReadHalf<DuplexStream>,
        write: WriteHalf<DuplexStream>,
        hangup: std::future::Pending<()>,
        closes: Arc<Mutex<Vec<bool>>>,
    }

    impl Local for Application {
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
            self.closes.lock().unwrap().push(clean);
        }
    }

    type DaemonHub = Hub<MemCarrier, MemSource, Echoes>;
    type ClientFlows = Flows<MemCarrier, MemSource>;

    const DELEGATION: &str = "delegation";

    /// Authenticates a tunnel session as `node` and connects it: the daemon's side feeds the
    /// hub, the client's side the client's flows, which take the session's `TUNNEL_READY`.
    fn authenticate(
        hub: &DaemonHub,
        flows: &ClientFlows,
        node: &str,
    ) -> (MemCarrier, Box<dyn std::any::Any>) {
        let (client_session, daemon_session): (NoiseTransport, NoiseTransport) = sessions();
        let authenticated =
            hub.authenticate(node.into(), DELEGATION.into(), daemon_session.flows());
        let ((client_carrier, mut at_client), (daemon_carrier, mut at_daemon)) = connection();
        let daemon = hub.clone();
        let node: Arc<str> = node.into();
        tokio::spawn(async move {
            while let Some(mut source) = at_daemon.recv().await {
                let mut prefix = [0];
                if source.read_exact(&mut prefix).await.is_ok() && prefix == [FLOW_SEGMENT_PREFIX] {
                    daemon.intake(Arc::clone(&node), daemon_carrier.clone(), source);
                }
            }
        });
        let client = flows.clone();
        tokio::spawn(async move {
            while let Some(mut source) = at_client.recv().await {
                let mut prefix = [0];
                if source.read_exact(&mut prefix).await.is_ok() && prefix == [FLOW_SEGMENT_PREFIX] {
                    client.intake(source);
                }
            }
        });
        flows.ready(
            &authenticated.ready,
            Route {
                flows: client_session.flows(),
                carrier: client_carrier.clone(),
            },
        );
        (client_carrier, Box::new((client_session, daemon_session)))
    }

    /// Passes the client's releases on to the hub, as `FLOW_RELEASE` would, from `node`.
    fn releasing(
        hub: &DaemonHub,
        mut owed: mpsc::UnboundedReceiver<u64>,
        node: Arc<Mutex<String>>,
    ) {
        let hub = hub.clone();
        tokio::spawn(async move {
            while let Some(flow) = owed.recv().await {
                let node = node.lock().unwrap().clone();
                hub.release(&node, &FlowSet::new(vec![flow]).unwrap());
            }
        });
    }

    fn application() -> (Box<dyn Local>, DuplexStream, Arc<Mutex<Vec<bool>>>) {
        let (user, local) = duplex(256 * 1024);
        let (read, write) = tokio::io::split(local);
        let closes = Arc::<Mutex<Vec<bool>>>::default();
        let local = Application {
            read,
            write,
            hangup: std::future::pending(),
            closes: Arc::clone(&closes),
        };
        (Box::new(local), user, closes)
    }

    const LOCAL: Target = Target::Connect {
        address: std::net::IpAddr::V4(Ipv4Addr::LOCALHOST),
        port: 8080,
    };

    #[tokio::test]
    async fn a_flow_resumes_across_a_new_authentication_and_each_byte_arrives_once() {
        let hub: DaemonHub = Hub::new(Budgets::new(8 << 20, 16 << 20), Echoes);
        let (flows, owed) = Flows::new(Budgets::new(8 << 20, 16 << 20));
        let node = Arc::new(Mutex::new("first".to_owned()));
        releasing(&hub, owed, Arc::clone(&node));
        let (first, _keep_first) = authenticate(&hub, &flows, "first");
        let (local, user, closes) = application();
        let ended = flows.open(LOCAL, local);
        let sent = payload(3_000_000);
        let (mut reading, mut writing) = tokio::io::split(user);
        let writer = {
            let sent = sent.clone();
            tokio::spawn(async move {
                writing.write_all(&sent).await.unwrap();
                writing.shutdown().await.unwrap();
            })
        };
        let mut echoed = vec![0; 700_000];
        reading.read_exact(&mut echoed).await.unwrap();
        // The carrier dies, and the client authenticates a new tunnel session with new keys.
        first.kill();
        *node.lock().unwrap() = "second".to_owned();
        let (_second, _keep_second) = authenticate(&hub, &flows, "second");
        reading.read_to_end(&mut echoed).await.unwrap();
        writer.await.unwrap();
        assert!(echoed == sent, "the resumed echo differs");
        assert_eq!(ended.await.unwrap(), FlowState::Complete);
        assert_eq!(*closes.lock().unwrap(), [true]);
        for _ in 0..200 {
            if hub.held(DELEGATION).flows().is_empty() {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert!(
            hub.held(DELEGATION).flows().is_empty(),
            "the client released its flow"
        );
    }

    #[tokio::test]
    async fn a_flow_opened_before_any_session_waits_and_then_runs() {
        let hub: DaemonHub = Hub::new(Budgets::new(8 << 20, 16 << 20), Echoes);
        let (flows, owed) = Flows::new(Budgets::new(8 << 20, 16 << 20));
        releasing(&hub, owed, Arc::new(Mutex::new("node".to_owned())));
        let (local, user, _closes) = application();
        let ended = flows.open(LOCAL, local);
        let (_carrier, _keep) = authenticate(&hub, &flows, "node");
        let echoed = super::exchange(user, payload(10_000)).await;
        assert_eq!(echoed.len(), 10_000);
        assert_eq!(ended.await.unwrap(), FlowState::Complete);
    }

    #[tokio::test]
    async fn a_flow_the_daemon_never_received_is_reset_here_and_never_sent_again() {
        let hub: DaemonHub = Hub::new(Budgets::new(8 << 20, 16 << 20), Echoes);
        let (flows, _owed) = Flows::new(Budgets::new(8 << 20, 16 << 20));
        // A first session whose carrier never reaches the hub: the flow's OPEN is lost.
        let ((blackhole, _at_client), (_daemon_side, _unread)) = connection();
        let (client_session, _daemon_session) = sessions();
        flows.ready(
            &merkur_wire::tunnel::TunnelReady::default(),
            Route {
                flows: client_session.flows(),
                carrier: blackhole,
            },
        );
        let (local, _user, closes) = application();
        let ended = flows.open(LOCAL, local);
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
        // The next authentication's TUNNEL_READY does not name it.
        let (_carrier, _keep) = authenticate(&hub, &flows, "node");
        assert_eq!(
            ended.await.unwrap(),
            FlowState::Reset(merkur_wire::tunnel::flow::ResetCode::UnknownFlow)
        );
        assert_eq!(
            *closes.lock().unwrap(),
            [false],
            "it was cut short, so it is aborted"
        );
        assert!(
            hub.held(DELEGATION).flows().is_empty(),
            "no OPEN was resent"
        );
    }

    #[tokio::test]
    async fn a_copy_of_the_current_tunnel_ready_changes_nothing() {
        let hub: DaemonHub = Hub::new(Budgets::new(8 << 20, 16 << 20), Echoes);
        let (flows, owed) = Flows::new(Budgets::new(8 << 20, 16 << 20));
        releasing(&hub, owed, Arc::new(Mutex::new("node".to_owned())));
        let (client_session, daemon_session) = sessions();
        let authenticated =
            hub.authenticate("node".into(), DELEGATION.into(), daemon_session.flows());
        let ((carrier, mut at_client), (daemon_carrier, mut at_daemon)) = connection();
        let daemon = hub.clone();
        tokio::spawn(async move {
            while let Some(mut source) = at_daemon.recv().await {
                let mut prefix = [0];
                if source.read_exact(&mut prefix).await.is_ok() {
                    daemon.intake("node".into(), daemon_carrier.clone(), source);
                }
            }
        });
        let client = flows.clone();
        tokio::spawn(async move {
            while let Some(mut source) = at_client.recv().await {
                let mut prefix = [0];
                if source.read_exact(&mut prefix).await.is_ok() {
                    client.intake(source);
                }
            }
        });
        let route = Route {
            flows: client_session.flows(),
            carrier,
        };
        flows.ready(&authenticated.ready, route.clone());
        let (local, user, closes) = application();
        let ended = flows.open(LOCAL, local);
        let (mut reading, mut writing) = tokio::io::split(user);
        writing.write_all(b"before the copy").await.unwrap();
        let mut first = [0; 15];
        reading.read_exact(&mut first).await.unwrap();
        // The same authentication's READY again, as a later link carries it: no reset.
        flows.ready(&merkur_wire::tunnel::TunnelReady::default(), route);
        writing.write_all(b" and after").await.unwrap();
        writing.shutdown().await.unwrap();
        let mut rest = Vec::new();
        reading.read_to_end(&mut rest).await.unwrap();
        assert_eq!(rest, b" and after");
        assert_eq!(ended.await.unwrap(), FlowState::Complete);
        assert_eq!(*closes.lock().unwrap(), [true]);
    }

    #[tokio::test]
    async fn a_flow_that_never_sent_waits_through_an_outage_and_runs_after() {
        let hub: DaemonHub = Hub::new(Budgets::new(8 << 20, 16 << 20), Echoes);
        let (flows, owed) = Flows::new(Budgets::new(8 << 20, 16 << 20));
        releasing(&hub, owed, Arc::new(Mutex::new("node".to_owned())));
        // A session whose carrier is already dead: no segment can open on it.
        let ((dead, _at_client), (_daemon_side, _at_daemon)) = connection();
        dead.kill();
        let (stale_session, _stale_daemon) = sessions();
        flows.ready(
            &merkur_wire::tunnel::TunnelReady::default(),
            Route {
                flows: stale_session.flows(),
                carrier: dead,
            },
        );
        let (local, user, _closes) = application();
        let ended = flows.open(LOCAL, local);
        // The application speaks first: its request is read while nothing can be sent.
        let request = payload(20_000);
        let (mut reading, mut writing) = tokio::io::split(user);
        writing.write_all(&request).await.unwrap();
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
        // The next authentication does not name it, and it never sent: it runs then, under a
        // fresh id, with every byte its socket gave it.
        let (_carrier, _keep) = authenticate(&hub, &flows, "node");
        writing.shutdown().await.unwrap();
        let mut echoed = Vec::new();
        reading.read_to_end(&mut echoed).await.unwrap();
        assert!(echoed == request, "the request lost bytes");
        assert_eq!(ended.await.unwrap(), FlowState::Complete);
    }

    #[tokio::test]
    async fn a_copy_of_the_last_tunnel_ready_changes_nothing() {
        let hub: DaemonHub = Hub::new(Budgets::new(8 << 20, 16 << 20), Echoes);
        let (flows, owed) = Flows::new(Budgets::new(8 << 20, 16 << 20));
        releasing(&hub, owed, Arc::new(Mutex::new("node".to_owned())));
        let (client_session, daemon_session) = sessions();
        let authenticated =
            hub.authenticate("node".into(), DELEGATION.into(), daemon_session.flows());
        let ((carrier, mut at_client), (daemon_carrier, mut at_daemon)) = connection();
        let daemon = hub.clone();
        tokio::spawn(async move {
            while let Some(mut source) = at_daemon.recv().await {
                let mut prefix = [0];
                if source.read_exact(&mut prefix).await.is_ok() {
                    daemon.intake("node".into(), daemon_carrier.clone(), source);
                }
            }
        });
        let client = flows.clone();
        tokio::spawn(async move {
            while let Some(mut source) = at_client.recv().await {
                let mut prefix = [0];
                if source.read_exact(&mut prefix).await.is_ok() {
                    client.intake(source);
                }
            }
        });
        let route = Route {
            flows: client_session.flows(),
            carrier,
        };
        flows.ready(&authenticated.ready, route.clone());
        let (local, user, _closes) = application();
        let ended = flows.open(LOCAL, local);
        let (mut reading, mut writing) = tokio::io::split(user);
        writing.write_all(b"one").await.unwrap();
        let mut first = [0; 3];
        reading.read_exact(&mut first).await.unwrap();
        // The daemon's copy of the same authentication's READY, on another link.
        flows.ready(&authenticated.ready, route.clone());
        flows.carrier(route.carrier.clone());
        writing.write_all(b" two").await.unwrap();
        writing.shutdown().await.unwrap();
        let mut rest = Vec::new();
        reading.read_to_end(&mut rest).await.unwrap();
        assert_eq!(rest, b" two");
        assert_eq!(ended.await.unwrap(), FlowState::Complete);
    }

    #[tokio::test]
    async fn with_no_id_left_an_open_is_refused_at_once() {
        let (flows, _owed): (ClientFlows, _) = Flows::new(Budgets::new(8 << 20, 16 << 20));
        let ((carrier, _at_client), _daemon) = connection();
        let (client_session, _daemon_session) = sessions();
        let exhausted = merkur_wire::tunnel::TunnelReady {
            highest: u64::MAX,
            held: FlowSet::default(),
        };
        flows.ready(
            &exhausted,
            Route {
                flows: client_session.flows(),
                carrier,
            },
        );
        let (local, _user, closes) = application();
        assert_eq!(
            flows.open(LOCAL, local).await.unwrap(),
            FlowState::Reset(merkur_wire::tunnel::flow::ResetCode::Aborted)
        );
        assert_eq!(*closes.lock().unwrap(), [false]);
    }

    #[tokio::test]
    async fn idle_flows_hold_no_budget_and_an_active_one_keeps_moving() {
        use crate::RETAINED_BUDGET_FLOOR;
        let hub: DaemonHub = Hub::new(Budgets::new(8 << 20, 16 << 20), Echoes);
        // The least retained budget an end can have: one read's worth.
        let (flows, owed) = Flows::new(Budgets::new(RETAINED_BUDGET_FLOOR, 16 << 20));
        releasing(&hub, owed, Arc::new(Mutex::new("node".to_owned())));
        let (_carrier, _keep) = authenticate(&hub, &flows, "node");
        let mut idle = Vec::new();
        for _ in 0..10 {
            let (local, user, _closes) = application();
            idle.push((flows.open(LOCAL, local), user));
        }
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
        let (local, user, _closes) = application();
        let ended = flows.open(LOCAL, local);
        let sent = payload(500_000);
        let echoed = super::exchange(user, sent.clone()).await;
        assert!(echoed == sent, "the active flow stalled or lost bytes");
        assert_eq!(ended.await.unwrap(), FlowState::Complete);
        drop(idle);
    }

    #[tokio::test]
    async fn flows_gone_idle_below_their_receivers_threshold_give_the_budget_back() {
        use crate::RETAINED_BUDGET_FLOOR;
        let hub: DaemonHub = Hub::new(Budgets::new(8 << 20, 16 << 20), Echoes);
        let (flows, owed) = Flows::new(Budgets::new(RETAINED_BUDGET_FLOOR, 16 << 20));
        releasing(&hub, owed, Arc::new(Mutex::new("node".to_owned())));
        let (_carrier, _keep) = authenticate(&hub, &flows, "node");
        // Idle flows that each read while the budget had room, under an eighth of the daemon's
        // window, and together hold more than all of it: none of them ever met it full.
        let mut idle = Vec::new();
        for size in [30 * 1024, 30 * 1024, 10 * 1024] {
            let (local, user, _closes) = application();
            let ended = flows.open(LOCAL, local);
            let (mut reading, mut writing) = tokio::io::split(user);
            // An exchange first, so the daemon's first segment and its CREDIT are out before the
            // bytes that stay unacknowledged.
            writing.write_all(b"hello").await.unwrap();
            let mut hello = [0; 5];
            reading.read_exact(&mut hello).await.unwrap();
            writing.write_all(&payload(size)).await.unwrap();
            idle.push((ended, reading, writing));
            for _ in 0..100 {
                tokio::task::yield_now().await;
            }
        }
        for _ in 0..100 {
            tokio::task::yield_now().await;
        }
        let (local, user, _closes) = application();
        let ended = flows.open(LOCAL, local);
        let sent = payload(500_000);
        let echoed = super::exchange(user, sent.clone()).await;
        assert!(echoed == sent, "the active flow stalled or lost bytes");
        assert_eq!(ended.await.unwrap(), FlowState::Complete);
        drop(idle);
    }
}
