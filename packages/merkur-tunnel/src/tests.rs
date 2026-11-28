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
    let client = {
        let budgets = budgets.clone();
        tokio::spawn(async move {
            run(
                FLOW,
                flow,
                tokio::io::split(client_local),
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
            run(
                FLOW,
                Flow::accept(),
                tokio::io::split(daemon_local),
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
    let flow = run(
        FLOW,
        flow,
        tokio::io::split(local),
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
            run(
                FLOW,
                flow,
                tokio::io::split(local),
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
