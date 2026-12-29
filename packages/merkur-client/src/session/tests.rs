//! A session driven end to end against the in-process daemon: issuance, the
//! three dials, the three flights, the data attachment, then input the daemon
//! can open and parse, exactly as the dataplane would receive it.

use merkur_authorization::decode_len;
use merkur_codec::link::up::{Up, UpReceiver};
use merkur_e2e::{NoiseHandshake, NoiseTransport};
use merkur_edge_protocol::{Role, RoutingAttachment, RoutingPreface};
use merkur_wire::input_record::build;
use merkur_wire::protocol::{
    MSG_TYPE_GEOMETRY_CLAIM, MSG_TYPE_INPUT_RUN, MSG_TYPE_RESIZE, parse_input_run,
};
use merkur_wire::signaling::{ClientSignal, DaemonSignal, NoiseFinal};

use super::*;
use crate::test_support::{
    BROWSER_NODE_ID, Counter, DaemonLineage, NOW, account, answer, answer_signatures, delegate,
    issuance,
};

const DAEMON_ATTACHMENT: u64 = 42;

mod direct;
mod lanes;
mod recovery;

struct Harness {
    session: Session,
    entropy: Counter,
    signaling: ConnId,
    interactive: ConnId,
    bulk: ConnId,
    /// The daemon's answer to flight 1, before it is delivered, and the
    /// daemon's half of the handshake that flight 3 completes.
    ready: DaemonSignal,
    responder: Option<NoiseHandshake>,
    /// The daemon's rebind lineage for this session.
    lineage: DaemonLineage,
    delegate_public_key: Vec<u8>,
}

/// Every action but the recovery ledger's publications, which tests of the
/// ledger read with `drain_recovery`.
fn drain(session: &mut Session) -> Vec<Action> {
    std::iter::from_fn(|| session.poll_action())
        .filter(|action| !matches!(action, Action::Recovery { .. }))
        .collect()
}

/// The recovery ledger's publications among every pending action.
fn drain_recovery(session: &mut Session) -> Vec<(RecoveryOutcome, bool)> {
    std::iter::from_fn(|| session.poll_action())
        .filter_map(|action| {
            if let Action::Recovery { outcome, ended } = action {
                Some((*outcome, ended))
            } else {
                None
            }
        })
        .collect()
}

/// A session at Ready (the first ping's deadline is `NOW + 1_030`) and the
/// daemon's transport for it.
fn ready() -> (Harness, NoiseTransport) {
    let mut harness = authenticating();
    harness.session.handle(
        NOW + 6,
        Event::Connected(harness.interactive),
        &mut harness.entropy,
    );
    let (daemon, nonce, _) = deliver_ready(&mut harness, NOW + 20);
    ack_hello(&mut harness, &nonce);
    (harness, daemon)
}

/// The attachment `conn` ended for any reason but the relay egress budget.
fn closed(conn: ConnId) -> Event<'static> {
    Event::Closed {
        conn,
        egress_budget: false,
    }
}

fn signal(action: &Action) -> ClientSignal {
    let Action::SendReliable {
        channel: CHANNEL_SIGNALING,
        payload,
        ..
    } = action
    else {
        panic!("expected a signaling record, got {action:?}");
    };
    ClientSignal::parse(payload).expect("a valid client signal")
}

fn preface(bytes: &[u8]) -> RoutingPreface {
    let (len, json) = bytes.split_at(4);
    assert_eq!(
        u32::from_be_bytes(len.try_into().unwrap()) as usize,
        json.len()
    );
    serde_json::from_slice(json).unwrap()
}

/// The direct dial among `actions`, which it removes.
fn take_direct_dial(actions: &mut Vec<Action>) -> Option<ConnId> {
    let index = actions
        .iter()
        .position(|action| matches!(action, Action::DialDirect { .. }))?;
    let Action::DialDirect { conn, .. } = actions.remove(index) else {
        return None;
    };
    Some(conn)
}

/// Issuance, the three dials, and flight 1 on the signaling attachment.
fn authenticating() -> Harness {
    authenticating_with(None, false).0
}

/// Flight 1 and the carrier it rode: on signaling a signaling record, on the direct dial a
/// handshake record in the clear on that connection's own writer.
fn flight_one(
    action: &Action,
    signaling: ConnId,
    direct_dial: Option<ConnId>,
) -> Option<(&ConnId, &Vec<u8>)> {
    if let Action::SendReliable {
        conn,
        channel: CHANNEL_SIGNALING,
        payload,
    } = action
        && *conn == signaling
    {
        return Some((conn, payload));
    }
    if let Action::SendProof { conn, payload } = action
        && Some(*conn) == direct_dial
    {
        return Some((conn, payload));
    }
    None
}

/// [`authenticating`] for a page that kept `direct` for the daemon, and the
/// dial to it that leaves beside the issuance request; with `direct_first`,
/// that dial connects first and carries flight 1.
fn authenticating_with(
    direct: Option<DirectHint>,
    direct_first: bool,
) -> (Harness, Option<ConnId>) {
    let (delegation, daemon, binding) = account();
    let delegate_public_key = delegate().public_key().to_vec();
    let mut entropy = Counter(0);
    let mut session = Session::new(
        Config {
            browser_node_id: BROWSER_NODE_ID.into(),
            purpose: merkur_wire::tunnel::SessionPurpose::Terminal,
            relay_only: false,
        },
        delegation,
    );

    session.connect(0, daemon.id, None, direct, &mut entropy);
    let mut actions = drain(&mut session);
    let direct_dial = take_direct_dial(&mut actions);
    assert_eq!(actions[0], Action::Status(Status::Connecting));
    let Action::RequestIssuance(request) = &actions[1] else {
        panic!("{actions:?}")
    };
    assert_eq!(request.daemon_id, daemon.id);
    assert_eq!(request.delegation_id, "delegation-1");
    assert_eq!(request.browser_node_id, BROWSER_NODE_ID);
    assert_eq!(request.issuance_id.len(), 36);
    assert_eq!(&request.issuance_id[14..15], "4", "a version-4 id");

    session.handle(
        NOW,
        Event::Issued(Some(issuance(&daemon, binding))),
        &mut entropy,
    );
    let dials = drain(&mut session);
    let conns: Vec<ConnId> = dials
        .iter()
        .zip(EdgeLane::ALL)
        .map(|(action, expected)| {
            let Action::Dial {
                conn,
                lane,
                url,
                cert_hashes,
                preface: Some(bytes),
                candidate: false,
            } = action
            else {
                panic!("expected a dial, got {action:?}");
            };
            assert_eq!(*lane, expected);
            assert_eq!(url, "https://edge.merkur.example:4433");
            assert_eq!(cert_hashes.len(), 1);
            let preface = preface(bytes);
            assert_eq!(preface.session_id, expected.routing_id("session-1"));
            assert_eq!(preface.role, Role::Browser);
            assert_eq!(preface.version, PREFACE_VERSION);
            assert_eq!(preface.attachment, RoutingAttachment::Primary);
            assert_eq!(preface.daemon_id, daemon.id);
            *conn
        })
        .collect();
    assert_eq!(
        conns.len(),
        3,
        "all three dials start in one turn: {dials:?}"
    );
    let (signaling, interactive, bulk) = (conns[0], conns[1], conns[2]);
    // The delegate signs while the lanes dial; flight 1 waits for signaling.
    answer_signatures(&mut session, NOW + 1, &mut entropy);
    assert_eq!(drain(&mut session), [], "flight 1 waits for its lane");

    let first = match direct_dial {
        Some(dial) if direct_first => dial,
        _ => signaling,
    };
    session.handle(NOW + 5, Event::Connected(first), &mut entropy);
    let actions = drain(&mut session);
    assert_eq!(actions.len(), 2, "{actions:?}");
    let (carrier, payload) = flight_one(&actions[0], signaling, direct_dial)
        .unwrap_or_else(|| panic!("flight 1 first: {actions:?}"));
    assert_eq!(*carrier, first, "flight 1 rides the first carrier up");
    let flight = ClientSignal::parse(payload).expect("flight 1");
    assert_eq!(actions[1], Action::Status(Status::Authenticating));
    let (ready, responder, lineage) = answer(&daemon, &flight, &delegate_public_key);
    let harness = Harness {
        session,
        entropy,
        signaling,
        interactive,
        bulk,
        ready,
        responder: Some(responder),
        lineage,
        delegate_public_key,
    };
    (harness, direct_dial)
}

#[test]
fn a_cold_connect_holds_the_remembered_edge_open_while_the_server_answers() {
    let (delegation, daemon, binding) = account();
    let issued = issuance(&daemon, binding);
    let mut entropy = Counter(0);
    let mut session = Session::new(
        Config {
            browser_node_id: BROWSER_NODE_ID.into(),
            purpose: merkur_wire::tunnel::SessionPurpose::Terminal,
            relay_only: false,
        },
        delegation,
    );
    let edge = EdgeHint::remembered(&issued.edge_wt_url, &issued.edge_cert_hashes);
    assert!(
        edge.is_some(),
        "the host's copy of an issuance's edge reads back"
    );
    session.connect(0, daemon.id, edge, None, &mut entropy);
    let actions = drain(&mut session);
    let [
        Action::Status(Status::Connecting),
        Action::RequestIssuance(_),
        held @ ..,
    ] = &actions[..]
    else {
        panic!("the request leaves first: {actions:?}");
    };
    let held: Vec<(ConnId, EdgeLane)> = held
        .iter()
        .map(|action| {
            let Action::Dial {
                conn,
                lane,
                preface: None,
                ..
            } = action
            else {
                panic!("a held dial, got {action:?}");
            };
            (*conn, *lane)
        })
        .collect();
    assert_eq!(
        held.iter().map(|(_, lane)| *lane).collect::<Vec<_>>(),
        EdgeLane::ALL
    );
    session.handle(NOW, Event::Issued(Some(issued)), &mut entropy);
    let attached: Vec<ConnId> = drain(&mut session)
        .iter()
        .map(|action| {
            let Action::Preface {
                conn,
                preface: bytes,
            } = action
            else {
                panic!("the issuance attaches its held lanes, got {action:?}");
            };
            assert_eq!(preface(bytes).attachment, RoutingAttachment::Primary);
            *conn
        })
        .collect();
    assert_eq!(
        attached,
        held.iter().map(|(conn, _)| *conn).collect::<Vec<_>>()
    );
}

#[test]
fn a_signature_the_delegate_did_not_make_fails_closed_before_flight_one() {
    let (delegation, daemon, binding) = account();
    let mut entropy = Counter(0);
    let mut session = Session::new(
        Config {
            browser_node_id: BROWSER_NODE_ID.into(),
            purpose: merkur_wire::tunnel::SessionPurpose::Terminal,
            relay_only: false,
        },
        delegation,
    );
    session.connect(0, daemon.id, None, None, &mut entropy);
    drain(&mut session);
    session.handle(
        NOW,
        Event::Issued(Some(issuance(&daemon, binding))),
        &mut entropy,
    );
    let Action::Dial {
        conn: signaling, ..
    } = drain(&mut session)[0]
    else {
        panic!("signaling dials first");
    };
    session.handle(NOW + 5, Event::Connected(signaling), &mut entropy);
    assert_eq!(
        drain(&mut session),
        [],
        "nothing to send before the signature"
    );
    let request = session.take_signature_request().expect("one proof to sign");
    assert!(session.take_signature_request().is_none());
    // Another key's signature over the right proof, as a faulty signer returns.
    let forged = merkur_authorization::sign_session_delegation_proof(
        &request.proof,
        &crate::test_support::key(0x23),
        [0x77; 32],
    )
    .unwrap();
    session.signed(NOW + 6, request.id, Some(&forged), &mut entropy);
    assert!(session.is_closed());
    let actions = drain(&mut session);
    assert!(
        !actions
            .iter()
            .any(|action| matches!(action, Action::SendReliable { .. })),
        "flight 1 never leaves: {actions:?}"
    );
}

#[test]
fn a_signer_that_never_answers_ends_the_attempt_and_its_late_answer_is_dropped() {
    let (delegation, daemon, binding) = account();
    let mut entropy = Counter(0);
    let mut session = Session::new(
        Config {
            browser_node_id: BROWSER_NODE_ID.into(),
            purpose: merkur_wire::tunnel::SessionPurpose::Terminal,
            relay_only: false,
        },
        delegation,
    );
    session.connect(0, daemon.id, None, None, &mut entropy);
    drain(&mut session);
    session.handle(
        NOW,
        Event::Issued(Some(issuance(&daemon, binding))),
        &mut entropy,
    );
    drain(&mut session);
    let request = session.take_signature_request().expect("one proof to sign");
    assert_eq!(session.next_deadline(), Some(NOW + AUTH_PHASE_WATCHDOG_MS));
    session.handle_timeout(NOW + AUTH_PHASE_WATCHDOG_MS, &mut entropy);
    let actions = drain(&mut session);
    assert!(
        actions.contains(&Action::Status(Status::Reconnecting)),
        "a wedged signer is an attempt failure, not a hang: {actions:?}"
    );
    assert!(!session.is_closed());
    let signature = merkur_authorization::sign_session_delegation_proof(
        &request.proof,
        &delegate(),
        [0x77; 32],
    )
    .unwrap();
    session.signed(
        NOW + AUTH_PHASE_WATCHDOG_MS + 1,
        request.id,
        Some(&signature),
        &mut entropy,
    );
    assert!(
        !drain(&mut session)
            .iter()
            .any(|action| matches!(action, Action::SendReliable { .. })),
        "the abandoned attempt's flight never leaves"
    );
}

/// The daemon's transport once flight 3 has arrived, and the data-lane nonce
/// the client claimed for the interactive attachment.
fn deliver_ready(harness: &mut Harness, now_ms: u64) -> (NoiseTransport, [u8; 16], Vec<Action>) {
    let ready = harness.ready.to_json();
    harness.session.handle(
        now_ms,
        Event::Reliable {
            conn: harness.signaling,
            source: DAEMON_ATTACHMENT,
            channel: CHANNEL_SIGNALING,
            payload: ready.as_bytes(),
        },
        &mut harness.entropy,
    );
    let mut actions = drain(&mut harness.session);
    let ClientSignal::NoiseFinal(NoiseFinal { data, .. }) = signal(&actions[0]) else {
        panic!("flight 3 leaves first: {actions:?}");
    };
    let fence = actions
        .iter()
        .position(|action| matches!(action, Action::DisplayFence(DisplayFence { lineage }) if *lineage != 0))
        .expect("a new session fences the viewer's display lineage");
    actions.remove(fence);
    let mut responder = harness.responder.take().expect("flight 3 arrives once");
    responder
        .read_message(&decode_len(&data, data.len() * 3 / 4, "msg3").unwrap())
        .unwrap();
    let transport = responder.into_transport().unwrap();
    let nonce = actions
        .iter()
        .find_map(|action| match action {
            Action::SendReliable {
                conn,
                channel: CHANNEL_DATA_HELLO,
                payload,
            } if *conn == harness.interactive => {
                let (kind, nonce) = decode_data_handshake_frame(payload)?;
                (kind == DataHandshakeKind::Hello).then_some(nonce)
            }
            _ => None,
        })
        .unwrap_or([0; 16]);
    (transport, nonce, actions)
}

fn ack_hello(harness: &mut Harness, nonce: &[u8; 16]) -> Vec<Action> {
    let ack = encode_data_handshake_frame(DataHandshakeKind::Ack, nonce);
    harness.session.handle(
        NOW + 30,
        Event::Reliable {
            conn: harness.interactive,
            source: DAEMON_ATTACHMENT,
            channel: CHANNEL_DATA_HELLO,
            payload: &ack,
        },
        &mut harness.entropy,
    );
    drain(&mut harness.session)
}

/// Every record of the input runs in `actions`, as the daemon opens them.
fn received_input(
    transport: &mut NoiseTransport,
    actions: &[Action],
) -> Vec<(bool, u32, Vec<Vec<u8>>)> {
    received_runs(transport, actions)
        .into_iter()
        .map(|(datagram, base, entries)| {
            (
                datagram,
                base,
                entries.into_iter().map(|(record, _)| record).collect(),
            )
        })
        .collect()
}

/// One input run as the daemon opens it: whether it rode a datagram, its
/// base sequence, and each record with its modelled bit.
type Run = (bool, u32, Vec<(Vec<u8>, bool)>);

/// The run message in an input datagram, compact or whole. No display datagram told these
/// sessions what the daemon opened, so none is told against another.
pub(super) fn open_input_datagram(transport: &mut NoiseTransport, payload: &[u8]) -> Vec<u8> {
    if payload[0] & merkur_e2e::SHORT_DATAGRAM == 0 {
        assert_eq!(payload[0], CHANNEL_PTY);
        let lane = merkur_e2e::lane_for_channel(CHANNEL_PTY).unwrap();
        return transport.open_datagram(lane, &payload[1..]).unwrap();
    }
    let mut body = Vec::new();
    let up = open_compact(transport, &mut UpReceiver::default(), payload, &mut body);
    assert_eq!(up, Up::Run);
    encode_proto_frame(MSG_TYPE_INPUT_RUN, &body)
}

fn open_compact(
    transport: &mut NoiseTransport,
    uplink: &mut UpReceiver,
    payload: &[u8],
    body: &mut Vec<u8>,
) -> Up {
    let lane = merkur_e2e::lane_for_channel(CHANNEL_DISPLAY_ACK).unwrap();
    let mut plain = vec![0; payload.len()];
    let (counter, len) = transport
        .open_short_into(lane, payload[0], &payload[1..], &mut plain)
        .unwrap();
    uplink.expand(counter, &plain[..len], body).unwrap()
}

/// The input runs in `actions` with each record's modelled bit.
fn received_runs(transport: &mut NoiseTransport, actions: &[Action]) -> Vec<Run> {
    let lane = merkur_e2e::lane_for_channel(CHANNEL_PTY).unwrap();
    actions
        .iter()
        .filter_map(|action| {
            let (datagram, plaintext) = match action {
                // A heartbeat ping.
                Action::SendDatagram { payload, .. } if payload[0] == CHANNEL_CTRL => return None,
                Action::SendDatagram { payload, .. }
                | Action::SendInputDatagram { payload, .. } => {
                    (true, open_input_datagram(transport, payload))
                }
                Action::SendReliable {
                    channel: CHANNEL_PTY,
                    payload,
                    ..
                } => (false, transport.open_stream(lane, payload).unwrap()),
                _ => return None,
            };
            let (kind, body) = decode_proto_frame(&plaintext).unwrap();
            assert_eq!(kind, MSG_TYPE_INPUT_RUN);
            let (header, entries) = parse_input_run(body).expect("a canonical input run");
            Some((
                datagram,
                header.base_seq,
                entries
                    .map(|entry| (entry.payload.to_vec(), entry.shadow_modelled))
                    .collect(),
            ))
        })
        .collect()
}

#[test]
fn a_session_reaches_ready_and_delivers_input_the_daemon_opens() {
    let mut harness = authenticating();
    // The interactive dial lands during authentication; its HELLO waits for flight 3.
    harness.session.handle(
        NOW + 6,
        Event::Connected(harness.interactive),
        &mut harness.entropy,
    );
    assert!(drain(&mut harness.session).is_empty());
    // Typed before the session is ready: held, then sent at Ready.
    harness
        .session
        .send_input(NOW + 7, 1, build::press('a'), false);
    assert!(drain(&mut harness.session).is_empty());

    let (mut daemon, nonce, actions) = deliver_ready(&mut harness, NOW + 20);
    assert!(matches!(
        signal(&actions[1]),
        ClientSignal::DataAttach(DataClaim { lane: DataLane::Interactive, nonce: ref claimed }) if *claimed == hex(&nonce)
    ));
    assert_ne!(nonce, [0; 16]);
    assert_eq!(
        actions.len(),
        3,
        "noise_final, data_attach and the HELLO leave together: {actions:?}"
    );
    assert!(!harness.session.is_ready());

    let actions = ack_hello(&mut harness, &nonce);
    assert_eq!(actions[0], Action::Path(PathKind::Relay));
    assert_eq!(
        announced(&mut daemon, &actions[1], harness.interactive),
        RELAY_UNMEASURED
    );
    assert_eq!(actions[2], Action::Status(Status::Ready));
    assert!(harness.session.is_ready());
    // The held keystroke leaves, numbered from the daemon's next expected sequence.
    assert_eq!(
        received_input(&mut daemon, &actions[3..]),
        vec![(true, 1, vec![build::press('a')])]
    );

    // The path loses something. The next record: the datagram carries the whole
    // unacknowledged run, and the reliable stream what it has not carried yet.
    harness.session.has_lost = true;
    harness
        .session
        .send_input(NOW + 35, 2, build::press('b'), false);
    let actions = drain(&mut harness.session);
    assert_eq!(
        received_input(&mut daemon, &actions),
        vec![
            (true, 1, vec![build::press('a'), build::press('b')]),
            (false, 1, vec![build::press('a'), build::press('b')]),
        ]
    );

    // The daemon acknowledges `a`; the next run starts after it.
    let ack = encode_proto_frame(MSG_TYPE_INPUT_ACK, &1u32.to_be_bytes());
    let lane = merkur_e2e::lane_for_channel(CHANNEL_CTRL).unwrap();
    let sealed = daemon.seal_stream(lane, &ack).unwrap();
    harness.session.handle(
        NOW + 40,
        Event::Reliable {
            conn: harness.interactive,
            source: DAEMON_ATTACHMENT,
            channel: CHANNEL_CTRL,
            payload: &sealed,
        },
        &mut harness.entropy,
    );
    assert!(
        drain(&mut harness.session).is_empty(),
        "an input ACK is the session's own"
    );
    harness
        .session
        .send_input(NOW + 45, 3, build::press('c'), false);
    let actions = drain(&mut harness.session);
    assert_eq!(
        received_input(&mut daemon, &actions),
        vec![
            (true, 2, vec![build::press('b'), build::press('c')]),
            (false, 3, vec![build::press('c')]),
        ]
    );
}

#[test]
fn input_goes_out_under_the_daemons_numbering_and_frames_name_it_in_the_hosts() {
    let (mut harness, mut daemon) = ready();
    // The host counts from wherever it is; the daemon's count starts at 1.
    harness
        .session
        .send_input(NOW + 31, 500, build::press('a'), true);
    harness
        .session
        .send_input(NOW + 32, 501, build::press('b'), false);
    let runs = received_runs(&mut daemon, &drain(&mut harness.session));
    let datagram = runs.last().expect("the second record's run");
    assert!(runs.iter().all(|run| run.0), "nothing was lost, so no copy");
    assert_eq!(
        (datagram.1, datagram.2.clone()),
        (
            1,
            vec![(build::press('a'), true), (build::press('b'), false)]
        )
    );

    let lane = merkur_e2e::lane_for_channel(CHANNEL_DISPLAY_DATAGRAM).unwrap();
    let mut frame = vec![CHANNEL_DISPLAY_DATAGRAM];
    frame.extend_from_slice(&daemon.seal_datagram(lane, b"display").unwrap());
    harness.session.handle(
        NOW + 40,
        Event::Datagram {
            conn: harness.interactive,
            payload: &frame,
        },
        &mut harness.entropy,
    );
    let [Action::Terminal { input, .. }] = &drain(&mut harness.session)[..] else {
        panic!("one terminal frame");
    };
    assert_eq!(
        (
            input.local_for_wire(1),
            input.local_for_wire(2),
            input.local_for_wire(3)
        ),
        (Some(500), Some(501), None)
    );
}

/// A display frame of generation 1 that states input up to `input`.
fn display_frame(seq: u32, input: u32) -> Vec<u8> {
    use merkur_codec::{FrameHeader, FrameKind, MSG_TYPE_DISPLAY_PATCH, StreamHeader, wire};
    let header = FrameHeader {
        kind: FrameKind::Delta,
        memory_only: false,
        cols: 80,
        rows: 24,
        cursor_col: 0,
        cursor_row: 0,
        cursor_shape: 0,
        cursor_visible: 1,
        mode_flags: 0,
        row_count: 0,
        frame_id: seq,
        presentation_id: seq,
        presentation_member_index: 0,
        presentation_member_count: 1,
        row_predecessor_presentation_id: 0,
        presentation_coherent: false,
        presentation_end: true,
        chunk_index: 0,
        chunk_count: 1,
        demand_serial: 0,
        demand_limited: false,
        demand_prompt: false,
        demand_awaits_grant: false,
        closure_digest: 0,
        scroll_serial: 0,
        echo_horizon: input,
    };
    let stream = StreamHeader {
        msg_type: MSG_TYPE_DISPLAY_PATCH,
        flags: 0,
        body_len: 0,
        seq,
        generation: 1,
        input_seq: input,
    };
    let mut frame = [0u8; wire::MAX_WIRE_HEADER_BYTES];
    let len = wire::encode_wire_header(&stream, &header, &mut frame).unwrap();
    frame[..len].to_vec()
}

/// A short datagram reaches the viewer as the whole frame, after the screen check it carried,
/// and the input it states needs no other acknowledgement. One whose reference the session
/// never opened is dropped.
#[test]
fn short_display_datagrams_expand_and_acknowledge_input() {
    use merkur_codec::check::{Rows, ScreenCheck};
    use merkur_codec::link::{Beside, LinkSender};
    let (mut h, mut daemon) = ready();
    drain(&mut h.session);
    h.session.send_input(NOW + 31, 1, build::press('a'), true);
    drain(&mut h.session);
    h.session.handle(
        NOW + 31,
        Event::InputDatagramSent {
            conn: h.interactive,
            top_seq: 1,
        },
        &mut h.entropy,
    );
    assert!(!h.session.outbox.is_empty());
    let lane = merkur_e2e::lane_for_channel(CHANNEL_DISPLAY_DATAGRAM).unwrap();
    let mut link = LinkSender::default();
    let mut send = |seq: u32, input: u32, check: Option<ScreenCheck>| {
        let frame = display_frame(seq, input);
        let counter = daemon.next_datagram_counter(lane).unwrap();
        let mut compact = Vec::new();
        let beside = Beside {
            check,
            uplink: 32,
            input: Some((input, 4)),
        };
        assert!(link.compact(counter, &frame, &beside, &mut compact));
        let mut wire = vec![0; compact.len() + merkur_e2e::SHORT_OVERHEAD];
        daemon
            .seal_short_into(lane, link.acknowledged(), &compact, &mut wire)
            .unwrap();
        link.note_acknowledged(1, seq);
        (wire, frame)
    };
    let deliver = |h: &mut Harness, wire: &[u8]| {
        h.session.handle(
            NOW + 40,
            Event::Datagram {
                conn: h.interactive,
                payload: wire,
            },
            &mut h.entropy,
        );
        drain(&mut h.session)
            .into_iter()
            .filter_map(|action| {
                let Action::Terminal {
                    channel, payload, ..
                } = action
                else {
                    return None;
                };
                Some((channel, payload))
            })
            .collect::<Vec<_>>()
    };
    let (wire, frame) = send(1, 0, None);
    assert_eq!(deliver(&mut h, &wire), [(CHANNEL_DISPLAY_DATAGRAM, frame)]);
    assert!(!h.session.outbox.is_empty(), "nothing new was stated");
    let check = ScreenCheck::of(Rows([1, 0, 0, 0]), [7]);
    let (wire, frame) = send(2, 1, Some(check));
    let got = deliver(&mut h, &wire);
    assert_eq!(got.len(), 2);
    assert_eq!(got[0].0, CHANNEL_CTRL);
    let (kind, body) = decode_proto_frame(&got[0].1).unwrap();
    assert_eq!(kind, MSG_TYPE_DISPLAY_SCREEN_CHECK);
    let (generation, seq, read) = ScreenCheck::read_record(body).unwrap();
    assert_eq!((generation, seq, read.hash), (1, 2, check.hash));
    assert_eq!(got[1], (CHANNEL_DISPLAY_DATAGRAM, frame));
    assert!(h.session.outbox.is_empty());
    // Nine milliseconds after it left, of which the daemon held it four.
    assert_eq!(h.session.heartbeat.srtt_ms(), Some(5.0));
    let Phase::Established(established) = &h.session.phase else {
        panic!("established");
    };
    assert_eq!(established.uplink.acknowledged(), Some(31));
    assert!(deliver(&mut h, &wire).is_empty(), "a replay");
    // The third is lost, and the daemon, wrongly told it arrived, names it.
    let _ = send(3, 1, None);
    let (wire, _) = send(4, 1, None);
    assert!(deliver(&mut h, &wire).is_empty());
}

/// The daemon takes a check it hears nothing of for confirmed.
#[test]
fn a_failed_check_there_is_no_room_to_answer_is_owed_an_answer() {
    let (mut h, mut daemon) = ready();
    drain(&mut h.session);
    h.session
        .set_reliable_blocked(NOW + 30, h.interactive, CHANNEL_CTRL, true);
    h.session.send_display_row_hashes(5, &[(1, 2)]);
    let sent: Vec<_> = std::iter::from_fn(|| h.session.poll_available_io_action()).collect();
    assert!(sent.is_empty());
    h.session
        .set_reliable_blocked(NOW + 31, h.interactive, CHANNEL_CTRL, false);
    let lane = merkur_e2e::lane_for_channel(CHANNEL_CTRL).unwrap();
    let sent: Vec<_> = drain(&mut h.session)
        .into_iter()
        .filter_map(|action| {
            let Action::SendReliable {
                channel: CHANNEL_CTRL,
                payload,
                ..
            } = action
            else {
                return None;
            };
            daemon.open_stream(lane, &payload).ok()
        })
        .collect();
    let expected = encode_proto_frame(MSG_TYPE_DISPLAY_ROW_HASHES, &5u32.to_be_bytes());
    assert!(sent.contains(&expected), "{sent:?}");
}

#[test]
fn terminal_frames_reach_the_viewer_opened() {
    let mut harness = authenticating();
    harness.session.handle(
        NOW + 6,
        Event::Connected(harness.interactive),
        &mut harness.entropy,
    );
    let (mut daemon, nonce, _) = deliver_ready(&mut harness, NOW + 20);
    ack_hello(&mut harness, &nonce);

    let lane = merkur_e2e::lane_for_channel(CHANNEL_DISPLAY_DATAGRAM).unwrap();
    let mut datagram = vec![CHANNEL_DISPLAY_DATAGRAM];
    datagram.extend_from_slice(&daemon.seal_datagram(lane, b"display").unwrap());
    harness.session.handle(
        NOW + 50,
        Event::Datagram {
            conn: harness.interactive,
            payload: &datagram,
        },
        &mut harness.entropy,
    );
    assert_eq!(
        drain(&mut harness.session),
        vec![Action::Terminal {
            channel: CHANNEL_DISPLAY_DATAGRAM,
            datagram: true,
            payload: b"display".to_vec(),
            // Genesis rotated the numbering, and no input maps under it yet.
            input: InputMapping {
                epoch: 2,
                ..InputMapping::default()
            },
        }]
    );

    // A frame that does not open under the session's keys is dropped.
    let last = datagram.len() - 1;
    datagram[last] ^= 1;
    harness.session.handle(
        NOW + 51,
        Event::Datagram {
            conn: harness.interactive,
            payload: &datagram,
        },
        &mut harness.entropy,
    );
    assert!(drain(&mut harness.session).is_empty());
}

#[test]
fn a_frame_buffer_serves_the_frames_after_it() {
    let mut harness = authenticating();
    harness.session.handle(
        NOW + 6,
        Event::Connected(harness.interactive),
        &mut harness.entropy,
    );
    let (mut daemon, nonce, _) = deliver_ready(&mut harness, NOW + 20);
    ack_hello(&mut harness, &nonce);
    harness.session.buffers.0.clear();

    let sealed = |daemon: &mut NoiseTransport, channel: u8, plaintext: &[u8]| {
        let lane = merkur_e2e::lane_for_channel(channel).unwrap();
        let mut frame = vec![channel];
        frame.extend_from_slice(&daemon.seal_datagram(lane, plaintext).unwrap());
        frame
    };
    let receive = |harness: &mut Harness, frame: &[u8]| {
        harness.session.handle(
            NOW + 50,
            Event::Datagram {
                conn: harness.interactive,
                payload: frame,
            },
            &mut harness.entropy,
        );
        drain(&mut harness.session)
    };

    // The viewer's frame leaves with its buffer, and the host hands it back.
    let frame = sealed(&mut daemon, CHANNEL_DISPLAY_DATAGRAM, &[7; 200]);
    let Some(Action::Terminal { payload, .. }) = receive(&mut harness, &frame).pop() else {
        panic!("one terminal frame");
    };
    assert!(harness.session.buffers.0.is_empty());
    let storage = payload.as_ptr();
    harness.session.recycle(payload);

    // The next frame opens into it.
    let frame = sealed(&mut daemon, CHANNEL_DISPLAY_DATAGRAM, &[8; 120]);
    let Some(Action::Terminal { payload, .. }) = receive(&mut harness, &frame).pop() else {
        panic!("one terminal frame");
    };
    assert_eq!(payload, [8; 120]);
    assert_eq!(payload.as_ptr(), storage);
    harness.session.recycle(payload);

    // A frame the session consumes itself keeps it, and so does one that
    // does not open.
    let ack = sealed(
        &mut daemon,
        CHANNEL_PTY,
        &encode_proto_frame(MSG_TYPE_INPUT_ACK, &0u32.to_be_bytes()),
    );
    assert!(receive(&mut harness, &ack).is_empty());
    let mut forged = sealed(&mut daemon, CHANNEL_DISPLAY_DATAGRAM, &[9; 64]);
    *forged.last_mut().unwrap() ^= 1;
    assert!(receive(&mut harness, &forged).is_empty());
    assert_eq!(harness.session.buffers.0.len(), 1);
    assert_eq!(harness.session.buffers.0[0].as_ptr(), storage);

    // A frame the session seals to send takes it too.
    harness
        .session
        .send_input(NOW + 60, 500, build::press('a'), true);
    assert!(drain(&mut harness.session).iter().any(|action| matches!(
        action,
        Action::SendInputDatagram { payload, .. } if payload.as_ptr() == storage
    )));
}

#[test]
fn display_acks_ride_the_ack_datagram_and_the_reliable_backstop_at_its_cadence() {
    let mut harness = authenticating();
    harness.session.handle(
        NOW + 6,
        Event::Connected(harness.interactive),
        &mut harness.entropy,
    );
    let (mut daemon, nonce, _) = deliver_ready(&mut harness, NOW + 20);
    // What the viewer asks at the fence waits for the carrier, once.
    harness.session.request_display_snapshot(NOW + 50);
    harness.session.request_display_snapshot(NOW + 50);
    assert!(drain(&mut harness.session).is_empty());
    let actions = ack_hello(&mut harness, &nonce);
    let ctrl = merkur_e2e::lane_for_channel(CHANNEL_CTRL).unwrap();
    let control: Vec<Vec<u8>> = actions
        .iter()
        .filter_map(|action| match action {
            Action::SendReliable {
                channel: CHANNEL_CTRL,
                payload,
                ..
            } => Some(daemon.open_stream(ctrl, payload).unwrap()),
            _ => None,
        })
        .collect();
    let requests = control
        .iter()
        .filter(|frame| {
            decode_proto_frame(frame).expect("a control frame")
                == (MSG_TYPE_DISPLAY_SNAPSHOT_REQUEST, &[][..])
        })
        .count();
    assert_eq!(requests, 1);

    let ack = DisplayAckPayload {
        generation: 3,
        largest_seq: 9,
        received: [0b101, 0, 0, 0],
        recovered: [0; 4],
        grant: 2,
        mz_refusals: 0,
    };
    harness.session.send_display_ack(NOW + 40, &ack, false);
    let actions = drain(&mut harness.session);
    let [
        Action::SendDatagram { conn, payload },
        Action::SendReliable {
            channel: CHANNEL_CTRL,
            payload: reliable,
            ..
        },
    ] = &actions[..]
    else {
        panic!("a new generation's ACK takes both lanes: {actions:?}");
    };
    assert_eq!(*conn, harness.interactive);
    let up = open_compact(
        &mut daemon,
        &mut UpReceiver::default(),
        payload,
        &mut Vec::new(),
    );
    assert_eq!(up, Up::Ack(ack.into()));
    let opened = daemon.open_stream(ctrl, reliable).unwrap();
    assert_eq!(
        decode_proto_frame(&opened),
        Some((MSG_TYPE_DISPLAY_ACK, &ack.encode()[..]))
    );

    // Inside the cadence a plain advance rides the datagram alone.
    let next = DisplayAckPayload {
        largest_seq: 10,
        ..ack
    };
    harness.session.send_display_ack(NOW + 50, &next, false);
    let actions = drain(&mut harness.session);
    assert!(
        matches!(
            &actions[..],
            [Action::SendDatagram { .. } | Action::SendInputDatagram { .. }]
        ),
        "{actions:?}"
    );

    // Rows a digest showed diverged, in the body the daemon parses.
    harness.session.send_display_resync_rows(3, &[1, 4]);
    let resync = ctrl_frame(
        &mut daemon,
        &drain(&mut harness.session),
        harness.interactive,
    );
    assert_eq!(
        decode_proto_frame(&resync),
        Some((
            MSG_TYPE_DISPLAY_RESYNC_ROWS,
            &[0, 0, 0, 3, 0, 2, 0, 1, 0, 4][..]
        ))
    );
}

#[test]
fn an_unanswered_hello_is_retried_three_times_then_left_to_recovery() {
    let mut harness = authenticating();
    harness.session.handle(
        NOW + 6,
        Event::Connected(harness.interactive),
        &mut harness.entropy,
    );
    let (_, nonce, _) = deliver_ready(&mut harness, NOW + 20);
    assert_eq!(
        harness.session.next_deadline(),
        Some(NOW + 20 + HELLO_RETRY_MS)
    );

    let mut hellos = 1;
    while let Some(at) = harness
        .session
        .next_deadline()
        .filter(|at| *at < NOW + 20 + HEARTBEAT_INTERVAL_MS)
    {
        harness.session.handle_timeout(at, &mut harness.entropy);
        let actions = drain(&mut harness.session);
        assert_eq!(actions.len(), 2, "{actions:?}");
        assert!(matches!(
            signal(&actions[0]),
            ClientSignal::DataAttach { .. }
        ));
        assert_eq!(
            actions[1],
            Action::SendReliable {
                conn: harness.interactive,
                channel: CHANNEL_DATA_HELLO,
                payload: encode_data_handshake_frame(DataHandshakeKind::Hello, &nonce),
            }
        );
        hellos += 1;
    }
    assert_eq!(hellos, HELLO_ATTEMPTS);
    // Only the epoch's renewal, at half the issued 60 s lifetime, is left on
    // the clock: the heartbeat starts at Ready.
    assert_eq!(harness.session.next_deadline(), Some(NOW + 20 + 30_000));

    // Those went to a daemon attachment that was dead. The one that replaces it is greeted at once.
    harness.session.handle(
        NOW + 5_000,
        Event::Splice(
            harness.interactive,
            merkur_edge_protocol::SpliceControlEvent::CounterpartAttached {
                counterpart_attachment_id: 9,
            },
        ),
        &mut harness.entropy,
    );
    assert!(drain(&mut harness.session).contains(&Action::SendReliable {
        conn: harness.interactive,
        channel: CHANNEL_DATA_HELLO,
        payload: encode_data_handshake_frame(DataHandshakeKind::Hello, &nonce),
    }));
}

/// The message types of every control frame in `actions`, as the daemon opens
/// them.
fn ctrl_types(daemon: &mut NoiseTransport, actions: &[Action]) -> Vec<(u8, Vec<u8>)> {
    let lane = merkur_e2e::lane_for_channel(CHANNEL_CTRL).unwrap();
    actions
        .iter()
        .filter_map(|action| match action {
            Action::SendReliable {
                channel: CHANNEL_CTRL,
                payload,
                ..
            } => {
                let frame = daemon.open_stream(lane, payload).unwrap();
                let (kind, body) = decode_proto_frame(&frame).expect("a control frame");
                Some((kind, body.to_vec()))
            }
            _ => None,
        })
        .collect()
}

#[test]
fn a_resume_claim_waits_for_the_carrier_and_falls_back_to_a_snapshot_unanswered() {
    let mut harness = authenticating();
    harness.session.handle(
        NOW + 6,
        Event::Connected(harness.interactive),
        &mut harness.entropy,
    );
    let (mut daemon, nonce, _) = deliver_ready(&mut harness, NOW + 20);
    let resume = DisplayResume {
        generation: 7,
        applied_seq: 12,
        repair_id: 1,
        cols: 80,
        rows: 2,
        row_hashes: Some(vec![0x0102_0304_0506_0708, 9]),
    };
    harness.session.send_display_resume(NOW + 21, &resume);
    assert!(drain(&mut harness.session).is_empty());
    let actions = ack_hello(&mut harness, &nonce);
    let resumes: Vec<_> = ctrl_types(&mut daemon, &actions)
        .into_iter()
        .filter(|(kind, _)| *kind == MSG_TYPE_DISPLAY_RESUME)
        .collect();
    // The body `handle_display_resume` parses, the row hashes big-endian.
    let mut body = vec![0, 0, 0, 7, 0, 0, 0, 12, 0, 0, 0, 1, 0, 80, 0, 2, 2, 0, 0, 2];
    body.extend_from_slice(&[1, 2, 3, 4, 5, 6, 7, 8, 0, 0, 0, 0, 0, 0, 0, 9]);
    assert_eq!(resumes, [(MSG_TYPE_DISPLAY_RESUME, body)]);

    // Nothing answered it within the watchdog: a snapshot is asked for.
    assert!(harness.session.next_deadline() <= Some(NOW + 30 + DISPLAY_RESUME_WATCHDOG_MS));
    harness
        .session
        .handle_timeout(NOW + 30 + DISPLAY_RESUME_WATCHDOG_MS, &mut harness.entropy);
    let sent = ctrl_types(&mut daemon, &drain(&mut harness.session));
    assert!(
        sent.contains(&(MSG_TYPE_DISPLAY_SNAPSHOT_REQUEST, Vec::new())),
        "{sent:?}"
    );

    // A claimless resume, answered by display: no snapshot request follows.
    let claimless = DisplayResume {
        row_hashes: None,
        ..resume
    };
    harness.session.send_display_resume(NOW + 1_100, &claimless);
    let sent = ctrl_types(&mut daemon, &drain(&mut harness.session));
    assert_eq!(
        sent,
        [(
            MSG_TYPE_DISPLAY_RESUME,
            vec![0, 0, 0, 7, 0, 0, 0, 12, 0, 0, 0, 1, 0, 80, 0, 2]
        )]
    );
    let lane = merkur_e2e::lane_for_channel(CHANNEL_DISPLAY_DATAGRAM).unwrap();
    let mut datagram = vec![CHANNEL_DISPLAY_DATAGRAM];
    datagram.extend_from_slice(&daemon.seal_datagram(lane, b"display").unwrap());
    harness.session.handle(
        NOW + 1_150,
        Event::Datagram {
            conn: harness.interactive,
            payload: &datagram,
        },
        &mut harness.entropy,
    );
    drain(&mut harness.session);
    harness.session.handle_timeout(
        NOW + 1_100 + DISPLAY_RESUME_WATCHDOG_MS,
        &mut harness.entropy,
    );
    let sent = ctrl_types(&mut daemon, &drain(&mut harness.session));
    assert!(
        !sent.contains(&(MSG_TYPE_DISPLAY_SNAPSHOT_REQUEST, Vec::new())),
        "{sent:?}"
    );
}

/// The carrier announcement `action` carries, as the daemon opens it.
pub(super) fn announced(
    daemon: &mut NoiseTransport,
    action: &Action,
    conn: ConnId,
) -> CarrierPrimary {
    let frame = ctrl_frame(daemon, std::slice::from_ref(action), conn);
    let Some((MSG_TYPE_CARRIER_PRIMARY, body)) = decode_proto_frame(&frame) else {
        panic!("not a carrier announcement: {frame:?}");
    };
    CarrierPrimary::parse(body).expect("a well-formed carrier announcement")
}

/// The relay alone, announced before anything was measured.
const RELAY_UNMEASURED: CarrierPrimary = CarrierPrimary {
    announcement: 1,
    direct: false,
    direct_floor_us: 0,
    relay_floor_us: 0,
};

/// The one CTRL frame in `actions`, as the daemon opens it.
fn ctrl_frame(daemon: &mut NoiseTransport, actions: &[Action], conn: ConnId) -> Vec<u8> {
    let [
        Action::SendReliable {
            conn: sent_on,
            channel: CHANNEL_CTRL,
            payload,
        },
    ] = actions
    else {
        panic!("{actions:?}");
    };
    assert_eq!(*sent_on, conn);
    let lane = merkur_e2e::lane_for_channel(CHANNEL_CTRL).unwrap();
    daemon.open_stream(lane, payload).unwrap()
}

/// The heartbeat ping `action` is, if it is one: the connection that took it, whether on the
/// stream, and what it says.
fn heartbeat_ping(
    daemon: &mut NoiseTransport,
    action: &Action,
) -> Option<(ConnId, bool, HeartbeatPing)> {
    let lane = merkur_e2e::lane_for_channel(CHANNEL_CTRL)?;
    let (conn, reliable, frame) = if let Action::SendReliable {
        conn,
        channel: CHANNEL_CTRL,
        payload,
    } = action
    {
        (*conn, true, daemon.open_stream(lane, payload).ok()?)
    } else if let Action::SendDatagram { conn, payload } = action
        && let [CHANNEL_CTRL, sealed @ ..] = &payload[..]
    {
        (*conn, false, daemon.open_datagram(lane, sealed).ok()?)
    } else {
        return None;
    };
    let (MSG_TYPE_HEARTBEAT_PING, body) = decode_proto_frame(&frame)? else {
        return None;
    };
    Some((conn, reliable, HeartbeatPing::parse(body)?))
}

/// The daemon's timed pong to `token`, its clock at `clock_us`, arriving at `at`.
fn timed_pong(
    harness: &mut Harness,
    daemon: &mut NoiseTransport,
    at: u64,
    token: [u8; 4],
    clock_us: u64,
) -> Vec<Action> {
    let lane = merkur_e2e::lane_for_channel(CHANNEL_CTRL).unwrap();
    let mut body = token.to_vec();
    body.extend_from_slice(&clock_us.to_be_bytes());
    let mut datagram = vec![CHANNEL_CTRL];
    datagram.extend_from_slice(
        &daemon
            .seal_datagram(lane, &encode_proto_frame(MSG_TYPE_HEARTBEAT_PONG, &body))
            .unwrap(),
    );
    harness.session.handle(
        at,
        Event::Datagram {
            conn: harness.interactive,
            payload: &datagram,
        },
        &mut harness.entropy,
    );
    drain(&mut harness.session)
}

/// The next heartbeat ping the session sends, and when.
fn next_ping(harness: &mut Harness, daemon: &mut NoiseTransport) -> (u64, bool, HeartbeatPing) {
    for _ in 0..8 {
        let at = harness.session.next_deadline().expect("a deadline");
        harness.session.handle_timeout(at, &mut harness.entropy);
        for action in drain(&mut harness.session) {
            if let Some((_, reliable, ping)) = heartbeat_ping(daemon, &action) {
                return (at, reliable, ping);
            }
        }
    }
    panic!("no heartbeat ping");
}

/// Once a round trip is measured a ping is one datagram that echoes the last timed pong once, with
/// how long it was held. One whose answer is overdue is asked again on the stream, and once a
/// deadline has lapsed so is every one after.
#[test]
fn a_ping_echoes_the_last_pong_and_is_reliable_once_a_deadline_lapsed() {
    let mut h = authenticating();
    h.session
        .handle(NOW + 6, Event::Connected(h.interactive), &mut h.entropy);
    let (mut daemon, nonce, _) = deliver_ready(&mut h, NOW + 20);
    let (_, reliable, first) = ack_hello(&mut h, &nonce)
        .iter()
        .find_map(|action| heartbeat_ping(&mut daemon, action))
        .expect("the ready session pings");
    assert!(reliable && first.echo.is_none(), "nothing is measured yet");
    let at = NOW + 50;
    timed_pong(&mut h, &mut daemon, at, first.token, 0x1_0000_0007);
    let (second_at, reliable, second) = next_ping(&mut h, &mut daemon);
    assert!(!reliable);
    assert_eq!(
        second.echo,
        Some(PongEcho {
            clock_us: 7,
            held_ms: u16::try_from(second_at - at).unwrap(),
        })
    );

    // One lost datagram: asked again before the deadline, which dials nothing.
    let (again_at, reliable, again) = next_ping(&mut h, &mut daemon);
    assert!(reliable && again_at < second_at + 250);
    assert_eq!(again.echo, None, "a pong is echoed once");
    let answered_at = again_at + 20;
    let actions = timed_pong(&mut h, &mut daemon, answered_at, again.token, 9);
    let dialled = |actions: &[Action]| {
        actions
            .iter()
            .any(|action| matches!(action, Action::Dial { .. }))
    };
    assert!(!dialled(&actions));
    let (third_at, reliable, third) = next_ping(&mut h, &mut daemon);
    assert!(!reliable, "one answer late is not a lossy path");
    assert_eq!(third.echo.map(|echo| echo.clock_us), Some(9));

    // Neither ask is answered, and the deadline lapses.
    let (_, reliable, _) = next_ping(&mut h, &mut daemon);
    assert!(reliable);
    let (lapsed_at, reliable, probe) = next_ping(&mut h, &mut daemon);
    assert!(reliable && lapsed_at >= third_at + 250);
    timed_pong(&mut h, &mut daemon, lapsed_at + 20, probe.token, 11);
    let (_, reliable, last) = next_ping(&mut h, &mut daemon);
    assert!(reliable, "the session has lost something");
    assert_eq!(last.echo.map(|echo| echo.clock_us), Some(11));
}

#[test]
fn the_heartbeat_pings_from_ready_and_a_pong_ends_its_deadline() {
    let mut harness = authenticating();
    harness.session.handle(
        NOW + 6,
        Event::Connected(harness.interactive),
        &mut harness.entropy,
    );
    let (mut daemon, nonce, _) = deliver_ready(&mut harness, NOW + 20);
    let actions = ack_hello(&mut harness, &nonce);
    // The relay chosen and announced, Ready, the geometry's
    // acquire, then the first ping on the interactive lane.
    assert_eq!(
        announced(&mut daemon, &actions[1], harness.interactive),
        RELAY_UNMEASURED
    );
    let acquire = ctrl_frame(&mut daemon, &actions[3..4], harness.interactive);
    assert_eq!(acquire[0], MSG_TYPE_GEOMETRY_CLAIM);
    let [ping] = &actions[4..] else {
        panic!("{actions:?}");
    };
    let token = (NOW + 30) * 1_000;
    assert_eq!(
        heartbeat_ping(&mut daemon, ping),
        Some((
            harness.interactive,
            true,
            HeartbeatPing {
                token: token.to_be_bytes()[4..].try_into().unwrap(),
                echo: None,
            }
        ))
    );
    // Its pong deadline is one initial RTO.
    assert_eq!(harness.session.next_deadline(), Some(NOW + 30 + 1_000));

    // The daemon's datagram pong is proof, a sample, and a reading of its
    // animation clock within that round trip; the steady tick is left.
    let mut pong = token.to_be_bytes()[4..].to_vec();
    pong.extend_from_slice(&5u64.to_be_bytes());
    let lane = merkur_e2e::lane_for_channel(CHANNEL_CTRL).unwrap();
    let mut datagram = vec![CHANNEL_CTRL];
    datagram.extend_from_slice(
        &daemon
            .seal_datagram(lane, &encode_proto_frame(MSG_TYPE_HEARTBEAT_PONG, &pong))
            .unwrap(),
    );
    harness.session.handle(
        NOW + 70,
        Event::Datagram {
            conn: harness.interactive,
            payload: &datagram,
        },
        &mut harness.entropy,
    );
    // The relay's first floor is news to the daemon.
    let actions = drain(&mut harness.session);
    assert_eq!(
        announced(&mut daemon, &actions[0], harness.interactive),
        CarrierPrimary {
            announcement: 2,
            relay_floor_us: 40_000,
            ..RELAY_UNMEASURED
        }
    );
    assert_eq!(
        actions[1..],
        [Action::GraphicsClock {
            monotonic_us: 5,
            rtt_ms: 40
        }]
    );
    assert_eq!(harness.session.heartbeat.srtt_ms(), Some(40.0));
    assert_eq!(
        harness.session.next_deadline(),
        Some(NOW + 30 + HEARTBEAT_INTERVAL_MS)
    );

    // A daemon ping is answered on the carrier it came by, echoing its token.
    let ping = encode_proto_frame(MSG_TYPE_HEARTBEAT_PING, &9u64.to_be_bytes());
    let sealed = daemon.seal_stream(lane, &ping).unwrap();
    harness.session.handle(
        NOW + 80,
        Event::Reliable {
            conn: harness.interactive,
            source: DAEMON_ATTACHMENT,
            channel: CHANNEL_CTRL,
            payload: &sealed,
        },
        &mut harness.entropy,
    );
    let actions = drain(&mut harness.session);
    let pong = ctrl_frame(&mut daemon, &actions, harness.interactive);
    let mut expected = 9u64.to_be_bytes().to_vec();
    expected.extend_from_slice(&((NOW + 80) * 1_000).to_be_bytes());
    assert_eq!(
        decode_proto_frame(&pong),
        Some((MSG_TYPE_HEARTBEAT_PONG, &expected[..]))
    );
}

/// The geometry intent each input run in `actions` carries.
fn run_fences(
    transport: &mut NoiseTransport,
    actions: &[Action],
) -> Vec<Option<merkur_wire::protocol::RunGeometry>> {
    let lane = merkur_e2e::lane_for_channel(CHANNEL_PTY).unwrap();
    actions
        .iter()
        .filter_map(|action| {
            let plaintext = if let Action::SendDatagram { payload, .. }
            | Action::SendInputDatagram { payload, .. } = action
            {
                open_input_datagram(transport, payload)
            } else if let Action::SendReliable {
                channel: CHANNEL_PTY,
                payload,
                ..
            } = action
            {
                transport.open_stream(lane, payload).unwrap()
            } else {
                return None;
            };
            let (_, body) = decode_proto_frame(&plaintext).unwrap();
            Some(
                parse_input_run(body)
                    .expect("a canonical input run")
                    .0
                    .geometry,
            )
        })
        .collect()
}

#[test]
fn a_focused_host_takes_the_geometry_with_its_viewport_at_ready() {
    let mut harness = authenticating();
    harness.session.set_focused(true);
    harness.session.set_viewport(80, 24, Some((10.0, 20.5)));
    harness.session.handle(
        NOW + 6,
        Event::Connected(harness.interactive),
        &mut harness.entropy,
    );
    let (mut daemon, nonce, _) = deliver_ready(&mut harness, NOW + 20);
    let viewport = |cols: u16, rows: u16, seq: u32| {
        let mut bytes = cols.to_be_bytes().to_vec();
        bytes.extend_from_slice(&rows.to_be_bytes());
        bytes.extend_from_slice(&seq.to_be_bytes());
        bytes.extend_from_slice(&(10u32 << 16).to_be_bytes());
        bytes.extend_from_slice(&((20u32 << 16) + (1 << 15)).to_be_bytes());
        bytes
    };
    // The epoch's take carries the viewport, so the geometry is granted and
    // sized in one owner turn, whoever held it, with no round trip first.
    let mut take = vec![2];
    take.extend_from_slice(&0u64.to_be_bytes());
    take.extend_from_slice(&viewport(80, 24, 1));
    let sent = ctrl_types(&mut daemon, &ack_hello(&mut harness, &nonce));
    assert_eq!(
        sent[0],
        (MSG_TYPE_CARRIER_PRIMARY, RELAY_UNMEASURED.encode().to_vec())
    );
    assert_eq!(sent[1], (MSG_TYPE_GEOMETRY_CLAIM, take));

    let lane = merkur_e2e::lane_for_channel(CHANNEL_CTRL).unwrap();
    let mut state = vec![1];
    state.extend_from_slice(&1u64.to_be_bytes());
    state.extend_from_slice(&1u32.to_be_bytes());
    let frame = encode_proto_frame(MSG_TYPE_GEOMETRY_STATE, &state);
    let sealed = daemon.seal_stream(lane, &frame).unwrap();
    harness.session.handle(
        NOW + 40,
        Event::Reliable {
            conn: harness.interactive,
            source: DAEMON_ATTACHMENT,
            channel: CHANNEL_CTRL,
            payload: &sealed,
        },
        &mut harness.entropy,
    );
    // Granted with the acquire's own resize: nothing follows it.
    assert!(matches!(
        &drain(&mut harness.session)[..],
        [Action::GeometryState(geometry::GeometryStatus::Owner)]
    ));

    harness.session.set_viewport(100, 30, Some((10.0, 20.5)));
    let mut resize = viewport(100, 30, 2);
    resize.extend_from_slice(&1u64.to_be_bytes());
    assert_eq!(
        ctrl_types(&mut daemon, &drain(&mut harness.session)),
        [(MSG_TYPE_RESIZE, resize.clone())]
    );

    // Input typed after the resize carries it, positioned at its own wire
    // sequence, on the datagram and on the reliable backstop.
    harness
        .session
        .send_input(NOW + 50, 1, build::press('s'), false);
    let fences = run_fences(&mut daemon, &drain(&mut harness.session));
    let expected = merkur_wire::protocol::RunGeometry::new(1, MSG_TYPE_RESIZE, &resize);
    assert!(!fences.is_empty());
    assert!(fences.iter().all(|fence| *fence == expected), "{fences:?}");

    // A host that knows no cell pixels states its grid with zero metrics.
    harness.session.set_viewport(90, 28, None);
    let mut resize = 90u16.to_be_bytes().to_vec();
    resize.extend_from_slice(&28u16.to_be_bytes());
    resize.extend_from_slice(&3u32.to_be_bytes());
    resize.extend_from_slice(&[0; 8]);
    resize.extend_from_slice(&1u64.to_be_bytes());
    assert_eq!(
        ctrl_types(&mut daemon, &drain(&mut harness.session)),
        [(MSG_TYPE_RESIZE, resize)]
    );
}

#[test]
fn a_refused_or_mismatched_issuance_closes_the_session() {
    let (delegation, daemon, binding) = account();
    let mut entropy = Counter(0);
    let mut session = Session::new(
        Config {
            browser_node_id: BROWSER_NODE_ID.into(),
            purpose: merkur_wire::tunnel::SessionPurpose::Terminal,
            relay_only: false,
        },
        delegation,
    );
    session.connect(0, "daemon-2", None, None, &mut entropy);
    drain(&mut session);
    session.handle(
        NOW,
        Event::Issued(Some(issuance(&daemon, binding))),
        &mut entropy,
    );
    assert_eq!(
        drain(&mut session),
        vec![Action::Status(Status::Closed(CloseReason::IssuanceFailed))]
    );

    session.connect(0, "daemon-2", None, None, &mut entropy);
    drain(&mut session);
    session.handle(NOW, Event::Issued(None), &mut entropy);
    assert_eq!(
        drain(&mut session),
        vec![Action::Status(Status::Closed(CloseReason::IssuanceFailed))]
    );
}

#[test]
fn link_definitions_reach_the_viewer_only_from_reliable_control() {
    let (mut harness, mut daemon) = ready();
    let frame = encode_proto_frame(MSG_TYPE_DISPLAY_LINK_TABLE, &[1]);
    for channel in [CHANNEL_CTRL, CHANNEL_PTY] {
        let lane = merkur_e2e::lane_for_channel(channel).unwrap();
        let mut datagram = vec![channel];
        datagram.extend_from_slice(&daemon.seal_datagram(lane, &frame).unwrap());
        harness.session.handle(
            NOW + 40,
            Event::Datagram {
                conn: harness.interactive,
                payload: &datagram,
            },
            &mut harness.entropy,
        );
        assert!(drain(&mut harness.session).is_empty());
        let sealed = daemon.seal_stream(lane, &frame).unwrap();
        harness.session.handle(
            NOW + 41,
            Event::Reliable {
                conn: harness.interactive,
                source: DAEMON_ATTACHMENT,
                channel,
                payload: &sealed,
            },
            &mut harness.entropy,
        );
        let actions = drain(&mut harness.session);
        if channel == CHANNEL_CTRL {
            assert!(matches!(&actions[..], [Action::Terminal {
                channel: CHANNEL_CTRL, datagram: false, payload, ..
            }] if *payload == frame));
        } else {
            assert!(actions.is_empty());
        }
    }
}

#[test]
fn program_urls_require_authenticated_reliable_ctrl_and_explicit_retention_receipts() {
    let (mut harness, mut daemon) = ready();
    let id = OpenUrlId { epoch: 7, seq: 3 };
    let mut body = id.encode().to_vec();
    body.extend_from_slice(b"https://example.com/a;b?q=1");
    let frame = encode_proto_frame(MSG_TYPE_OPEN_URL, &body);
    let lane = merkur_e2e::lane_for_channel(CHANNEL_CTRL).unwrap();
    let sealed = daemon.seal_stream(lane, &frame).unwrap();
    harness.session.handle(
        NOW + 60,
        Event::Reliable {
            conn: harness.interactive,
            source: DAEMON_ATTACHMENT,
            channel: CHANNEL_CTRL,
            payload: &sealed,
        },
        &mut harness.entropy,
    );
    assert_eq!(
        drain(&mut harness.session),
        vec![Action::OpenUrl {
            id,
            url: "https://example.com/a;b?q=1".into(),
        }]
    );
    // Parsing alone cannot stop the daemon offering a request. The host first
    // retains it, then sends the receipt, which traverses the authenticated lane.
    harness.session.acknowledge_open_url(id);
    let ack = ctrl_frame(
        &mut daemon,
        &drain(&mut harness.session),
        harness.interactive,
    );
    assert_eq!(
        decode_proto_frame(&ack),
        Some((MSG_TYPE_OPEN_URL_ACK, id.encode().as_slice()))
    );
    for channel in [CHANNEL_CTRL, CHANNEL_PTY] {
        let lane = merkur_e2e::lane_for_channel(channel).unwrap();
        let mut datagram = vec![channel];
        datagram.extend_from_slice(&daemon.seal_datagram(lane, &frame).unwrap());
        harness.session.handle(
            NOW + 61,
            Event::Datagram {
                conn: harness.interactive,
                payload: &datagram,
            },
            &mut harness.entropy,
        );
        assert!(drain(&mut harness.session).is_empty());
    }
    let lane = merkur_e2e::lane_for_channel(CHANNEL_PTY).unwrap();
    let sealed = daemon.seal_stream(lane, &frame).unwrap();
    harness.session.handle(
        NOW + 62,
        Event::Reliable {
            conn: harness.interactive,
            source: DAEMON_ATTACHMENT,
            channel: CHANNEL_PTY,
            payload: &sealed,
        },
        &mut harness.entropy,
    );
    assert!(drain(&mut harness.session).is_empty());
    body.truncate(8);
    body.extend_from_slice(b"file:///etc/passwd");
    let sealed = daemon
        .seal_stream(
            merkur_e2e::lane_for_channel(CHANNEL_CTRL).unwrap(),
            &encode_proto_frame(MSG_TYPE_OPEN_URL, &body),
        )
        .unwrap();
    harness.session.handle(
        NOW + 63,
        Event::Reliable {
            conn: harness.interactive,
            source: DAEMON_ATTACHMENT,
            channel: CHANNEL_CTRL,
            payload: &sealed,
        },
        &mut harness.entropy,
    );
    assert!(drain(&mut harness.session).is_empty());
}

#[test]
fn terminal_ui_requires_an_authenticated_reliable_ctrl_and_rejects_forged_effects() {
    let (mut harness, mut daemon) = ready();
    let effect = merkur_wire::terminal_ui::TerminalUi::Notification {
        title: "ready".into(),
        body: "a;b".into(),
    };
    let frame = effect.encode().unwrap();
    for channel in [CHANNEL_CTRL, CHANNEL_PTY, CHANNEL_DISPLAY_DATAGRAM] {
        let lane = merkur_e2e::lane_for_channel(channel).unwrap();
        let mut datagram = vec![channel];
        datagram.extend_from_slice(&daemon.seal_datagram(lane, &frame).unwrap());
        harness.session.handle(
            NOW + 70,
            Event::Datagram {
                conn: harness.interactive,
                payload: &datagram,
            },
            &mut harness.entropy,
        );
        assert!(drain(&mut harness.session).is_empty());
        let sealed = daemon.seal_stream(lane, &frame).unwrap();
        harness.session.handle(
            NOW + 71,
            Event::Reliable {
                conn: harness.interactive,
                source: DAEMON_ATTACHMENT,
                channel,
                payload: &sealed,
            },
            &mut harness.entropy,
        );
        let actions = drain(&mut harness.session);
        if channel == CHANNEL_CTRL {
            assert_eq!(actions, [Action::TerminalUi(effect.clone())]);
        } else {
            assert!(actions.is_empty());
        }
    }
    let mut truncated = frame.to_vec();
    truncated.pop();
    let sealed = daemon
        .seal_stream(
            merkur_e2e::lane_for_channel(CHANNEL_CTRL).unwrap(),
            &truncated,
        )
        .unwrap();
    harness.session.handle(
        NOW + 72,
        Event::Reliable {
            conn: harness.interactive,
            source: DAEMON_ATTACHMENT,
            channel: CHANNEL_CTRL,
            payload: &sealed,
        },
        &mut harness.entropy,
    );
    assert!(drain(&mut harness.session).is_empty());
    let malformed = encode_proto_frame(MSG_TYPE_TERMINAL_UI, b"\x00x\x1b]52;c;bad");
    let sealed = daemon
        .seal_stream(
            merkur_e2e::lane_for_channel(CHANNEL_CTRL).unwrap(),
            &malformed,
        )
        .unwrap();
    harness.session.handle(
        NOW + 72,
        Event::Reliable {
            conn: harness.interactive,
            source: DAEMON_ATTACHMENT,
            channel: CHANNEL_CTRL,
            payload: &sealed,
        },
        &mut harness.entropy,
    );
    assert!(drain(&mut harness.session).is_empty());
}

#[test]
fn a_full_host_queue_does_not_fence_input_or_ack_io_and_keeps_host_fifo() {
    let (mut harness, _daemon) = ready();
    drain(&mut harness.session);
    harness
        .session
        .actions
        .push_back(Action::DisplayFence(DisplayFence { lineage: 9 }));
    harness
        .session
        .actions
        .push_back(Action::TerminalUi(TerminalUi::Title("remote".into())));
    harness
        .session
        .send_input(NOW + 21, 1, build::press('x'), false);
    assert!(matches!(
        harness.session.poll_io_action(),
        Some(Action::SendDatagram { .. } | Action::SendInputDatagram { .. })
    ));
    harness.session.request_display_snapshot(NOW + 21);
    assert!(matches!(
        harness.session.poll_io_action(),
        Some(Action::SendReliable { .. })
    ));
    let remaining: Vec<_> = std::iter::from_fn(|| harness.session.poll_io_action()).collect();
    assert!(remaining.iter().all(|action| matches!(
        action,
        Action::SendReliable { .. }
            | Action::SendDatagram { .. }
            | Action::SendInputDatagram { .. }
    )));
    assert!(matches!(
        harness.session.peek_host_action(),
        Some(Action::DisplayFence(DisplayFence { lineage: 9 }))
    ));
    assert!(matches!(
        harness.session.poll_host_action(),
        Some(Action::DisplayFence(DisplayFence { lineage: 9 }))
    ));
    assert!(
        matches!(harness.session.poll_host_action(), Some(Action::TerminalUi(TerminalUi::Title(title))) if title == "remote")
    );
    assert!(harness.session.poll_host_action().is_none());
}

#[test]
fn closed_sessions_discard_input_and_never_accumulate_failures_or_recovery_work() {
    let (mut harness, _daemon) = ready();
    drain(&mut harness.session);
    harness
        .session
        .send_input(NOW + 21, 1, build::press('x'), true);
    assert!(!harness.session.outbox.is_empty());
    harness.session.fail(NOW + 22, CloseReason::AuthRejected);
    assert!(harness.session.is_closed());
    assert!(harness.session.outbox.is_empty());
    let host_before: Vec<_> = harness
        .session
        .actions
        .iter()
        .filter(|action| action.is_host_output())
        .cloned()
        .collect();
    for sequence in 2..1000 {
        harness.session.send_input(
            NOW + sequence,
            sequence as u32,
            build::paste("private input"),
            true,
        );
        harness
            .session
            .handle_timeout(NOW + sequence, &mut harness.entropy);
        harness
            .session
            .connectivity_hint(NOW + sequence, &mut harness.entropy);
        harness
            .session
            .handle(NOW + sequence, Event::Issued(None), &mut harness.entropy);
    }
    assert!(harness.session.is_closed());
    assert!(harness.session.outbox.is_empty());
    assert!(harness.session.next_deadline().is_none());
    let host_after: Vec<_> = harness
        .session
        .actions
        .iter()
        .filter(|action| action.is_host_output())
        .cloned()
        .collect();
    assert_eq!(host_after, host_before);
    assert!(matches!(
        host_after.as_slice(),
        [Action::Status(Status::Closed(CloseReason::AuthRejected))]
    ));
}

#[test]
fn suspend_retires_carriers_and_work_but_keeps_unacknowledged_input() {
    let (mut harness, _) = ready();
    harness
        .session
        .send_input(NOW + 30, 1, build::press('s'), true);
    assert_eq!(harness.session.outbox.len(), 1);
    assert!(harness.session.next_deadline().is_some());
    harness.session.suspend(0);
    assert!(!harness.session.is_ready());
    assert_eq!(harness.session.next_deadline(), None);
    assert!(drain(&mut harness.session).is_empty());
    assert_eq!(
        harness.session.outbox.run(0, 1).collect::<Vec<_>>(),
        vec![(&build::press('s')[..], false)]
    );
    assert!(harness.session.issued.is_none());
    harness
        .session
        .connect(0, "daemon", None, None, &mut harness.entropy);
    let actions = drain(&mut harness.session);
    assert!(
        actions
            .iter()
            .any(|a| matches!(a, Action::RequestIssuance { .. }))
    );
    assert_eq!(harness.session.outbox.len(), 1);
}

#[test]
fn carrier_retirement_bypasses_blocked_io_without_reordering_other_actions() {
    let (mut h, _daemon) = ready();
    let conn = h.interactive;
    h.session.actions.clear();
    h.session
        .actions
        .push_back(Action::DisplayFence(DisplayFence { lineage: 91 }));
    h.session.actions.push_back(Action::SendReliable {
        conn,
        channel: CHANNEL_CTRL,
        payload: vec![1],
    });
    h.session.actions.push_back(Action::Close { conn });
    h.session.actions.push_back(Action::TerminalUi(
        merkur_wire::terminal_ui::TerminalUi::Title("queued".into()),
    ));
    assert_eq!(
        h.session.poll_close_action(NOW + 202),
        Some(Action::Close { conn })
    );
    assert!(h.session.poll_close_action(NOW + 202).is_none());
    assert!(
        h.session.poll_io_action().is_none(),
        "retired ciphertext cannot leave its owner"
    );
    assert!(matches!(
        h.session.poll_host_action(),
        Some(Action::DisplayFence(_))
    ));
    assert!(matches!(
        h.session.poll_host_action(),
        Some(Action::TerminalUi(_))
    ));
}

#[test]
fn stalled_reliable_input_keeps_datagram_ack_progress_and_flushes_only_the_unsent_suffix() {
    let (mut h, mut daemon) = ready();
    h.session.has_lost = true;
    drain(&mut h.session);
    h.session
        .set_reliable_blocked(NOW + 30, h.interactive, CHANNEL_PTY, true);
    h.session.send_input(NOW + 31, 1, build::press('a'), true);
    let sent: Vec<_> = std::iter::from_fn(|| h.session.poll_available_io_action()).collect();
    assert_eq!(
        received_input(&mut daemon, &sent),
        vec![(true, 1, vec![build::press('a')])]
    );
    assert_eq!(h.session.outbox.reliable_sent, 0);
    let lane = merkur_e2e::lane_for_channel(CHANNEL_CTRL).unwrap();
    let ack = encode_proto_frame(MSG_TYPE_INPUT_ACK, &1u32.to_be_bytes());
    let mut packet = vec![CHANNEL_CTRL];
    packet.extend(daemon.seal_datagram(lane, &ack).unwrap());
    h.session.handle(
        NOW + 32,
        Event::Datagram {
            conn: h.interactive,
            payload: &packet,
        },
        &mut h.entropy,
    );
    assert!(h.session.outbox.is_empty());
    h.session.send_input(NOW + 33, 2, build::press('b'), false);
    let sent: Vec<_> = std::iter::from_fn(|| h.session.poll_available_io_action()).collect();
    assert_eq!(
        received_input(&mut daemon, &sent),
        vec![(true, 2, vec![build::press('b')])]
    );
    h.session
        .set_reliable_blocked(NOW + 34, h.interactive, CHANNEL_PTY, false);
    let sent: Vec<_> = std::iter::from_fn(|| h.session.poll_available_io_action()).collect();
    assert_eq!(
        received_input(&mut daemon, &sent),
        vec![
            (true, 2, vec![build::press('b')]),
            (false, 2, vec![build::press('b')])
        ]
    );
    assert_eq!(h.session.outbox.reliable_sent, 1);
}

#[test]
fn stalled_control_keeps_latest_reliable_display_ack_and_datagrams_flowing() {
    let (mut h, mut daemon) = ready();
    drain(&mut h.session);
    h.session
        .set_reliable_blocked(NOW + 30, h.interactive, CHANNEL_CTRL, true);
    for seq in 1..1000 {
        let ack = DisplayAckPayload {
            generation: 3,
            largest_seq: seq,
            received: [1, 0, 0, 0],
            recovered: [0; 4],
            grant: 2,
            mz_refusals: 0,
        };
        h.session.send_display_ack(NOW + seq as u64, &ack, true);
        let actions: Vec<_> = std::iter::from_fn(|| h.session.poll_available_io_action()).collect();
        assert!(matches!(actions.as_slice(), [Action::SendDatagram { .. }]));
        assert!(h.session.actions.is_empty());
        assert_eq!(
            h.session.display_ack_owed.as_ref().unwrap().0.largest_seq,
            seq
        );
    }
    h.session
        .set_reliable_blocked(NOW + 2000, h.interactive, CHANNEL_CTRL, false);
    let actions: Vec<_> = std::iter::from_fn(|| h.session.poll_available_io_action()).collect();
    let reliable: Vec<_> = actions
        .iter()
        .filter_map(|action| match action {
            Action::SendReliable {
                channel: CHANNEL_CTRL,
                payload,
                ..
            } => Some(payload),
            _ => None,
        })
        .collect();
    assert_eq!(reliable.len(), 1);
    let opened = daemon
        .open_stream(
            merkur_e2e::lane_for_channel(CHANNEL_CTRL).unwrap(),
            reliable[0],
        )
        .unwrap();
    let (_, body) = decode_proto_frame(&opened).unwrap();
    assert_eq!(DisplayAckPayload::parse(body).unwrap().largest_seq, 999);
    assert!(h.session.display_ack_owed.is_none());
}

#[test]
fn a_blocked_writer_preserves_its_fifo_without_holding_other_writers_or_datagrams() {
    let (mut h, _) = ready();
    h.session.actions.clear();
    h.session
        .set_reliable_blocked(NOW + 30, h.interactive, CHANNEL_CTRL, true);
    h.session.actions.extend([
        Action::SendReliable {
            conn: h.interactive,
            channel: CHANNEL_CTRL,
            payload: vec![1],
        },
        Action::SendInputDatagram {
            conn: h.interactive,
            payload: vec![2],
            top_seq: 1,
        },
        Action::SendReliable {
            conn: h.interactive,
            channel: CHANNEL_PTY,
            payload: vec![3],
        },
        Action::SendReliable {
            conn: h.interactive,
            channel: CHANNEL_CTRL,
            payload: vec![4],
        },
    ]);
    assert!(matches!(
        h.session.poll_available_io_action(),
        Some(Action::SendInputDatagram { .. })
    ));
    assert!(matches!(
        h.session.poll_available_io_action(),
        Some(Action::SendReliable {
            channel: CHANNEL_PTY,
            ..
        })
    ));
    assert!(h.session.poll_available_io_action().is_none());
    h.session
        .set_reliable_blocked(NOW + 31, h.interactive, CHANNEL_CTRL, false);
    assert!(
        matches!(h.session.poll_available_io_action(), Some(Action::SendReliable { payload, .. }) if payload == vec![1])
    );
    assert!(
        matches!(h.session.poll_available_io_action(), Some(Action::SendReliable { payload, .. }) if payload == vec![4])
    );
}

#[test]
fn datagram_pings_keep_one_latest_plaintext_reply_per_stalled_provider() {
    let (mut h, mut daemon) = ready();
    drain(&mut h.session);
    h.session
        .set_reliable_blocked(NOW + 30, h.interactive, CHANNEL_CTRL, true);
    let lane = merkur_e2e::lane_for_channel(CHANNEL_CTRL).unwrap();
    for token in 1u64..1000 {
        let ping = encode_proto_frame(MSG_TYPE_HEARTBEAT_PING, &token.to_be_bytes());
        let mut packet = vec![CHANNEL_CTRL];
        packet.extend(daemon.seal_datagram(lane, &ping).unwrap());
        h.session.handle(
            NOW + 30,
            Event::Datagram {
                conn: h.interactive,
                payload: &packet,
            },
            &mut h.entropy,
        );
        assert!(h.session.actions.is_empty());
        assert_eq!(h.session.pong_owed.len(), 1);
    }
    h.session
        .set_reliable_blocked(NOW + 31, h.interactive, CHANNEL_CTRL, false);
    let Some(Action::SendReliable {
        conn,
        channel: CHANNEL_CTRL,
        payload,
    }) = h.session.poll_available_io_action()
    else {
        panic!("one retained reply");
    };
    assert_eq!(conn, h.interactive);
    let opened = daemon.open_stream(lane, &payload).unwrap();
    let (kind, body) = decode_proto_frame(&opened).unwrap();
    assert_eq!(kind, MSG_TYPE_HEARTBEAT_PONG);
    assert_eq!(&body[..8], &999u64.to_be_bytes());
    assert!(h.session.pong_owed.is_empty());
    assert!(h.session.poll_available_io_action().is_none());
}

#[test]
fn blocked_control_retains_bounded_host_facts_and_the_exact_union_of_repair_rows() {
    let (mut h, mut daemon) = ready();
    drain(&mut h.session);
    h.session
        .set_reliable_blocked(NOW + 30, h.interactive, CHANNEL_CTRL, true);
    for seq in 0u16..1000 {
        h.session.send_display_resync_rows(9, &[seq, seq]);
        let mut hint = [0u8; 11];
        hint[1..3].copy_from_slice(&seq.to_be_bytes());
        assert!(h.session.send_host_observation(&encode_proto_frame(
            merkur_wire::protocol::MSG_TYPE_TRANSPORT_HINT,
            &hint
        )));
        assert!(h.session.actions.is_empty());
        assert_eq!(h.session.host_observation_owed.iter().flatten().count(), 1);
    }
    assert!(!h.session.send_host_observation(&encode_proto_frame(
        merkur_wire::protocol::MSG_TYPE_TRANSPORT_HINT,
        &[0; 12]
    )));
    h.session
        .set_reliable_blocked(NOW + 31, h.interactive, CHANNEL_CTRL, false);
    let actions: Vec<_> = std::iter::from_fn(|| h.session.poll_available_io_action()).collect();
    assert_eq!(actions.len(), 2);
    let ctrl = merkur_e2e::lane_for_channel(CHANNEL_CTRL).unwrap();
    let mut repair = false;
    let mut hint = false;
    for action in actions {
        let Action::SendReliable { payload, .. } = action else {
            panic!("reliable retained intent");
        };
        let opened = daemon.open_stream(ctrl, &payload).unwrap();
        let (kind, body) = decode_proto_frame(&opened).unwrap();
        if kind == MSG_TYPE_DISPLAY_RESYNC_ROWS {
            assert_eq!(&body[..4], &9u32.to_be_bytes());
            assert_eq!(&body[4..6], &1000u16.to_be_bytes());
            let rows: Vec<_> = body[6..]
                .as_chunks::<2>()
                .0
                .iter()
                .map(|bytes| u16::from_be_bytes(*bytes))
                .collect();
            assert_eq!(rows, (0u16..1000).collect::<Vec<_>>());
            repair = true;
        } else {
            assert_eq!(kind, merkur_wire::protocol::MSG_TYPE_TRANSPORT_HINT);
            assert_eq!(&body[1..3], &999u16.to_be_bytes());
            hint = true;
        }
    }
    assert!(repair && hint);
}

#[test]
fn stale_writer_admission_cannot_grow_state_or_flush_a_live_blocked_suffix() {
    let (mut h, _) = ready();
    drain(&mut h.session);
    h.session
        .set_reliable_blocked(NOW + 30, h.interactive, CHANNEL_PTY, true);
    h.session.send_input(NOW + 31, 1, build::press('a'), false);
    while h.session.poll_available_io_action().is_some() {}
    for unknown in 1000..2000 {
        h.session
            .set_reliable_blocked(NOW + 32, ConnId(unknown), CHANNEL_PTY, true);
        h.session
            .set_reliable_blocked(NOW + 32, ConnId(unknown), CHANNEL_PTY, false);
    }
    assert_eq!(
        h.session.reliable_blocked,
        vec![(h.interactive, CHANNEL_PTY)]
    );
    assert_eq!(h.session.outbox.reliable_sent, 0);
    assert!(h.session.poll_available_io_action().is_none());
}

#[test]
fn closing_another_carrier_cannot_release_an_unfinished_live_crypto_lane() {
    let (mut h, _) = ready();
    drain(&mut h.session);
    h.session
        .set_reliable_blocked(NOW + 30, h.interactive, CHANNEL_CTRL, true);
    let hint = encode_proto_frame(merkur_wire::protocol::MSG_TYPE_TRANSPORT_HINT, &[0; 11]);
    assert!(h.session.send_host_observation(&hint));
    let retired = h.bulk;
    h.session.actions.push_back(Action::Close { conn: retired });
    assert_eq!(
        h.session.poll_close_action(NOW + 31),
        Some(Action::Close { conn: retired })
    );
    assert!(!h.session.has_reliable_capacity(CHANNEL_CTRL));
    assert!(h.session.poll_available_io_action().is_none());
    assert_eq!(h.session.host_observation_owed.iter().flatten().count(), 1);
}

#[test]
fn an_unsigned_auth_failed_cannot_end_an_authenticated_session_and_the_servers_denial_does() {
    let (mut h, _) = ready();
    drain(&mut h.session);
    h.session.send_input(NOW + 30, 1, build::press('s'), false);
    drain(&mut h.session);
    h.session.start_candidate(NOW + 31, &mut h.entropy);
    drain(&mut h.session);
    let candidate = h.session.candidate.as_ref().unwrap().conn;
    let failure = DaemonSignal::AuthFailed {
        reason: "session_rejected".into(),
    };
    let signaling = h.signaling;
    let json = failure.to_json();
    h.session.handle(
        NOW + 32,
        Event::Reliable {
            conn: signaling,
            source: DAEMON_ATTACHMENT,
            channel: CHANNEL_SIGNALING,
            payload: json.as_bytes(),
        },
        &mut h.entropy,
    );
    // The record carries no proof: the session, its candidate and its held
    // input stand as they were.
    assert_eq!(drain(&mut h.session), []);
    assert!(!h.session.is_closed());
    assert!(h.session.candidate.is_some());
    assert_eq!(h.session.outbox.len(), 1);

    h.session
        .handle(NOW + 32, Event::AuthorizationDenied, &mut h.entropy);
    let actions = drain(&mut h.session);
    assert!(h.session.is_closed());
    assert!(h.session.candidate.is_none());
    assert_eq!(h.session.outbox.len(), 0);
    assert!(actions.contains(&Action::Close { conn: candidate }));
    assert!(actions.contains(&Action::Close { conn: signaling }));
    assert_eq!(
        actions
            .iter()
            .filter(|action| matches!(
                action,
                Action::Status(Status::Closed(CloseReason::AuthRejected))
            ))
            .count(),
        1
    );
    h.session.handle(
        NOW + 33,
        Event::Closed {
            conn: signaling,
            egress_budget: false,
        },
        &mut h.entropy,
    );
    h.session.handle_timeout(NOW + 100_000, &mut h.entropy);
    assert!(drain(&mut h.session).is_empty());
    assert!(h.session.next_deadline().is_none());
}

fn deliver_signal(h: &mut Harness, now_ms: u64, signal: &DaemonSignal) -> Vec<Action> {
    let json = signal.to_json();
    h.session.handle(
        now_ms,
        Event::Reliable {
            conn: h.signaling,
            source: DAEMON_ATTACHMENT,
            channel: CHANNEL_SIGNALING,
            payload: json.as_bytes(),
        },
        &mut h.entropy,
    );
    drain(&mut h.session)
}

#[test]
fn a_forged_session_ready_leaves_the_attempt_for_the_daemons_own() {
    let mut h = authenticating();
    let DaemonSignal::SessionReady {
        daemon_nonce,
        ciphertext,
        daemon_signature,
        p256_signature,
        noise_msg2,
        ..
    } = h.ready.clone()
    else {
        unreachable!()
    };
    // The daemon's own fields under another input watermark than it signed.
    let forged = DaemonSignal::SessionReady {
        daemon_nonce,
        ciphertext,
        next_expected_input_seq: 8,
        daemon_signature,
        p256_signature,
        noise_msg2,
    };
    assert_eq!(deliver_signal(&mut h, NOW + 10, &forged), []);
    assert!(!h.session.is_closed());
    assert!(matches!(h.session.phase, Phase::Dialing { .. }));
    deliver_ready(&mut h, NOW + 20);
    assert!(matches!(h.session.phase, Phase::Established(_)));
}

#[test]
fn an_unsigned_auth_failed_while_dialing_ends_only_the_attempt() {
    let mut h = authenticating();
    let failure = DaemonSignal::AuthFailed {
        reason: "session_rejected".into(),
    };
    assert_eq!(
        deliver_signal(&mut h, NOW + 10, &failure),
        [
            Action::Status(Status::Reconnecting),
            Action::Close { conn: h.signaling },
            Action::Close {
                conn: h.interactive
            },
            Action::Close { conn: h.bulk },
            Action::RetryScheduled { failures: 1 },
        ]
    );
    assert!(!h.session.is_closed());
    // Recovery asks the server for a fresh issuance; the spent one is gone.
    let retry = h.session.next_deadline().expect("a retry is scheduled");
    h.session.handle_timeout(retry, &mut h.entropy);
    let actions = drain(&mut h.session);
    assert!(
        actions
            .iter()
            .any(|action| matches!(action, Action::RequestIssuance(_))),
        "{actions:?}"
    );
}

#[test]
fn authoritative_account_denial_terminates_while_transient_issuance_failure_retries() {
    let (mut h, _) = ready();
    drain(&mut h.session);
    h.session
        .handle(NOW + 31, Event::AuthorizationDenied, &mut h.entropy);
    assert!(h.session.is_closed());
    assert!(
        drain(&mut h.session).contains(&Action::Status(Status::Closed(CloseReason::AuthRejected)))
    );
    let (mut h, _) = ready();
    h.session.recovering = true;
    h.session.issue(0, &mut h.entropy);
    drain(&mut h.session);
    h.session
        .handle(NOW + 31, Event::IssuanceFailed, &mut h.entropy);
    assert!(!h.session.is_closed());
    assert!(h.session.next_deadline().is_some());

    let (mut h, _) = ready();
    h.session.recovering = true;
    h.session.issue(0, &mut h.entropy);
    drain(&mut h.session);
    h.session
        .handle(NOW + 31, Event::Issued(None), &mut h.entropy);
    assert!(
        h.session.is_closed(),
        "invalid successful responses are definitive"
    );
    assert!(
        drain(&mut h.session)
            .contains(&Action::Status(Status::Closed(CloseReason::IssuanceFailed)))
    );
    assert_eq!(h.session.next_deadline(), None);
}

#[test]
fn terminal_authorization_denial_discards_unstarted_account_and_wire_work() {
    let (mut h, _) = ready();
    drain(&mut h.session);
    h.session.issue(0, &mut h.entropy);
    assert!(
        h.session
            .actions
            .iter()
            .any(|action| matches!(action, Action::RequestIssuance(_)))
    );
    h.session
        .handle(NOW + 40, Event::AuthorizationDenied, &mut h.entropy);
    assert!(h.session.is_closed());
    while let Some(action) = h.session.poll_available_io_action() {
        assert!(
            matches!(action, Action::Close { .. }),
            "terminal state admits only retirement"
        );
    }
}

#[test]
fn a_graphics_job_is_told_to_a_recording_host_as_io_and_to_no_other() {
    let (mut h, _) = ready();
    drain(&mut h.session);
    let tile = |key: &str| graphics::GraphicsDemand {
        asset: graphics::GraphicsAsset::Tile,
        authority: [0x11; 32],
        frame: 0,
        key: key.into(),
        source: [0x11; 32],
        level: 0,
        x: 0,
        y: 0,
        width: 258,
        height: 258,
    };
    let lineage = h.session.display_lineage();
    let job = |action: &Action| matches!(action, Action::GraphicsJob { .. });

    // A host that records nothing is told nothing.
    h.session.graphics_demand(lineage, vec![tile("a")]);
    assert!(!drain(&mut h.session).iter().any(job));

    let enable = |on: u8| {
        encode_proto_frame(
            merkur_wire::protocol::MSG_TYPE_PERF_ENABLE,
            &[on, 0, 0, 0, 7],
        )
    };
    assert!(h.session.send_host_observation(&enable(1)));
    h.session
        .graphics_demand(lineage, vec![tile("a"), tile("b")]);
    // The transitions are I/O: no host output stands in front of them.
    assert!(
        std::iter::from_fn(|| h.session.poll_host_action()).all(|action| !job(&action)),
        "a transition waited behind host output"
    );
    let told: Vec<Action> = std::iter::from_fn(|| h.session.poll_available_io_action())
        .filter(job)
        .collect();
    assert_eq!(
        told,
        [
            Action::GraphicsJob {
                phase: graphics::GraphicsPhase::Demanded,
                job: 2,
                bytes: 0,
                failed: false
            },
            Action::GraphicsJob {
                phase: graphics::GraphicsPhase::Requested,
                job: 2,
                bytes: 0,
                failed: false
            }
        ]
    );

    // The host stops recording, and the next job is told to nobody.
    assert!(h.session.send_host_observation(&enable(0)));
    h.session
        .graphics_demand(lineage, vec![tile("a"), tile("b"), tile("c")]);
    assert!(!drain(&mut h.session).iter().any(job));
}

#[test]
fn reliable_backlog_is_split_into_valid_runs() {
    let (mut h, mut daemon) = ready();
    drain(&mut h.session);
    h.session
        .set_reliable_blocked(NOW + 30, h.interactive, CHANNEL_PTY, true);
    for seq in 1..=256 {
        h.session
            .send_input(NOW + 31, seq, build::text(&seq.to_string()), false);
        // Datagram loss while the reliable writer is blocked.
        drain(&mut h.session);
    }
    let mut received = Vec::new();
    while h.session.outbox.reliable_sent < h.session.outbox.len() {
        h.session
            .set_reliable_blocked(NOW + 32, h.interactive, CHANNEL_PTY, false);
        let sent: Vec<_> = std::iter::from_fn(|| h.session.poll_available_io_action()).collect();
        let runs = received_input(&mut daemon, &sent);
        let mut progressed = false;
        for (datagram, base, records) in runs {
            if !datagram {
                assert_eq!(base as usize, received.len() + 1);
                assert!(records.len() <= u8::MAX as usize);
                received.extend(records);
                progressed = true;
            }
        }
        assert!(
            progressed,
            "writer completion must advance the reliable suffix"
        );
    }
    assert_eq!(
        received,
        (1..=256)
            .map(|seq| build::text(&seq.to_string()))
            .collect::<Vec<_>>()
    );
}

/// More keys are held than a datagram or one stream run names, and the answer to the first of
/// them comes while that run is still being written.
#[test]
fn a_key_no_packet_carried_leaves_with_the_answer_that_makes_room_for_it() {
    let (mut h, mut daemon) = ready();
    drain(&mut h.session);
    for seq in 1..=256 {
        h.session
            .send_input(NOW + 30, seq, build::press('a'), false);
    }
    let mut taken = 0;
    while let Some(action) = h.session.poll_available_io_action() {
        if let Action::SendReliable { conn, channel, .. } = action {
            h.session
                .set_reliable_blocked(NOW + 30, conn, channel, true);
        }
        for (_, base, records) in received_input(&mut daemon, &[action]) {
            taken = taken.max(base as usize + records.len() - 1);
        }
    }
    assert_eq!(taken, 255, "one run holds no more");
    let ack = encode_proto_frame(MSG_TYPE_INPUT_ACK, &255u32.to_be_bytes());
    let mut packet = vec![CHANNEL_CTRL];
    let lane = merkur_e2e::lane_for_channel(CHANNEL_CTRL).unwrap();
    packet.extend(daemon.seal_datagram(lane, &ack).unwrap());
    h.session.handle(
        NOW + 31,
        Event::Datagram {
            conn: h.interactive,
            payload: &packet,
        },
        &mut h.entropy,
    );
    let sent: Vec<_> = std::iter::from_fn(|| h.session.poll_available_io_action()).collect();
    assert_eq!(
        received_input(&mut daemon, &sent),
        vec![(true, 256, vec![build::press('a')])]
    );
    // It is out, so neither another answer nor the finished write sends it again.
    h.session
        .set_reliable_blocked(NOW + 32, h.interactive, CHANNEL_PTY, false);
    let sent: Vec<_> = std::iter::from_fn(|| h.session.poll_available_io_action()).collect();
    assert_eq!(received_input(&mut daemon, &sent), vec![]);
}

fn graphics_content_reply(
    daemon: &mut NoiseTransport,
    png: &[u8],
    request: u64,
    first: u32,
    count: u32,
) -> Vec<u8> {
    use merkur_e2e::{CONTENT_CHUNK_BYTES, CONTENT_CHUNK_OVERHEAD, ContentDescriptor};

    let descriptor = ContentDescriptor::new(
        request,
        [17; 32],
        merkur_graphics::tile::object_root(png),
        u32::try_from(png.len()).unwrap(),
        first,
        count,
    )
    .unwrap();
    let mut sender = daemon.content_sender(descriptor).unwrap();
    let mut wire = sender.header().to_vec();
    let mut record = vec![0; CONTENT_CHUNK_BYTES + CONTENT_CHUNK_OVERHEAD];
    for chunk in png[descriptor.range()].chunks(CONTENT_CHUNK_BYTES) {
        let n = sender.seal_next(chunk, &mut record).unwrap();
        wire.extend_from_slice(&record[..n]);
    }
    wire
}

#[test]
fn carrier_retirement_resumes_graphics_without_finite_end() {
    use merkur_e2e::{CONTENT_CHUNK_BYTES, CONTENT_CHUNK_OVERHEAD, CONTENT_HEADER_BYTES};
    const CONTENT_STREAM: u8 = 0x80 | merkur_wire::protocol::CHANNEL_GRAPHICS_CONTENT;
    let (mut h, mut daemon) = ready();
    drain(&mut h.session);
    let lineage = h.session.display_lineage;
    let demand = graphics::GraphicsDemand {
        asset: graphics::GraphicsAsset::Tile,
        authority: [17; 32],
        frame: 0,
        key: "tile".into(),
        source: [17; 32],
        level: 0,
        x: 0,
        y: 0,
        width: 258,
        height: 258,
    };
    h.session.graphics_demand(lineage, vec![demand]);
    drain(&mut h.session);
    let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
    png.extend_from_slice(&258u32.to_be_bytes());
    png.extend_from_slice(&258u32.to_be_bytes());
    png.extend_from_slice(&[8, 6, 0, 0, 0]);
    png.extend_from_slice(&[0; 4]);
    png.extend_from_slice(&40_000u32.to_be_bytes());
    png.extend_from_slice(b"IDAT");
    png.extend((0..40_000u32).map(|n| n.to_le_bytes()[0]));
    png.extend_from_slice(&[0; 4]);
    png.extend_from_slice(b"\0\0\0\0IEND\xae\x42\x60\x82");
    let wire = graphics_content_reply(&mut daemon, &png, 1, 0, 3);
    h.session.handle(
        NOW + 31,
        Event::Finite {
            conn: h.bulk,
            stream: 7,
            part: graphics::FinitePart::Begin {
                channel: CONTENT_STREAM,
                total: u32::try_from(wire.len()).unwrap(),
            },
        },
        &mut h.entropy,
    );
    // Fill the remaining old-carrier slots: retirement must release all of them.
    for stream in 8..8 + merkur_e2e::CONTENT_MAX_TRANSFERS as u64 - 1 {
        h.session.handle(
            NOW + 31,
            Event::Finite {
                conn: h.bulk,
                stream,
                part: graphics::FinitePart::Begin {
                    channel: CONTENT_STREAM,
                    total: u32::try_from(wire.len()).unwrap(),
                },
            },
            &mut h.entropy,
        );
    }
    let two = CONTENT_HEADER_BYTES + 2 * (CONTENT_CHUNK_BYTES + CONTENT_CHUNK_OVERHEAD);
    h.session.handle(
        NOW + 31,
        Event::Finite {
            conn: h.bulk,
            stream: 7,
            part: graphics::FinitePart::Data(&wire[..two]),
        },
        &mut h.entropy,
    );
    h.session.handle(NOW + 32, closed(h.bulk), &mut h.entropy);
    // No finite End: the native carrier has aborted its readers.
    drain(&mut h.session);
    h.session.graphics.unavailable(1, true);
    let rest = graphics_content_reply(&mut daemon, &png, 2, 2, 1);
    let replacement = h.session.lanes.as_ref().unwrap().bulk;
    for part in [
        graphics::FinitePart::Begin {
            channel: CONTENT_STREAM,
            total: u32::try_from(rest.len()).unwrap(),
        },
        graphics::FinitePart::Data(&rest),
        graphics::FinitePart::End { complete: true },
    ] {
        h.session.handle(
            NOW + 33,
            Event::Finite {
                conn: replacement,
                stream: 8,
                part,
            },
            &mut h.entropy,
        );
    }
    assert!(
        drain(&mut h.session).iter().any(|action| matches!(action,
        Action::GraphicsAsset { bytes, .. } if bytes == &png)),
        "retirement must resume the authenticated partial asset"
    );
}

/// Until something is lost, input takes the reliable stream only when its datagram cannot hold
/// it all.
#[test]
fn input_is_copied_to_the_stream_from_the_first_loss() {
    let copied = |h: &mut Harness, daemon: &mut NoiseTransport| {
        let sent = drain(&mut h.session);
        received_input(daemon, &sent).iter().any(|run| !run.0)
    };
    let ack = |applied: u32, recovered: u32| {
        let mut ack = DisplayAckPayload {
            generation: 1,
            largest_seq: 3,
            received: [0; _],
            recovered: [0; _],
            grant: 0,
            mz_refusals: 0,
        };
        ack.received[0] = applied;
        ack.recovered[0] = recovered;
        ack
    };
    for (applied, recovered, lost) in [(0b111, 0, false), (0b101, 0, true), (0b111, 0b10, true)] {
        let (mut h, mut daemon) = ready();
        drain(&mut h.session);
        h.session.send_input(NOW + 31, 1, build::press('a'), false);
        assert!(!copied(&mut h, &mut daemon));
        h.session
            .send_display_ack(NOW + 32, &ack(applied, recovered), false);
        drain(&mut h.session);
        h.session.send_input(NOW + 33, 2, build::press('b'), false);
        assert_eq!(
            copied(&mut h, &mut daemon),
            lost,
            "{applied:b} {recovered:b}"
        );
    }
    let (mut h, mut daemon) = ready();
    drain(&mut h.session);
    h.session
        .send_input(NOW + 31, 1, build::text(&"p".repeat(5_000)), false);
    assert!(copied(&mut h, &mut daemon), "no datagram holds a paste");
}

#[test]
fn idle_retry_marks_duplicates_for_ack_replacement() {
    let (mut h, mut daemon) = ready();
    drain(&mut h.session);
    h.session.send_input(NOW + 31, 1, build::press('a'), false);
    let original = drain(&mut h.session);
    // The daemon applies it; the acknowledgement is lost.
    assert_eq!(received_input(&mut daemon, &original).len(), 1);
    h.session.handle(
        NOW + 32,
        Event::InputDatagramSent {
            conn: h.interactive,
            top_seq: 1,
        },
        &mut h.entropy,
    );
    let deadline = h
        .session
        .input_retry
        .deadline()
        .expect("retry armed by admission");
    h.session.handle_timeout(deadline, &mut h.entropy);
    let lane = merkur_e2e::lane_for_channel(CHANNEL_PTY).unwrap();
    let mut retries = 0;
    for action in drain(&mut h.session) {
        let plain = if let Action::SendInputDatagram { payload, .. } = action {
            open_input_datagram(&mut daemon, &payload)
        } else if let Action::SendReliable {
            channel: CHANNEL_PTY,
            payload,
            ..
        } = action
        {
            daemon.open_stream(lane, &payload).unwrap()
        } else {
            continue;
        };
        let (_, body) = decode_proto_frame(&plain).unwrap();
        let (header, entries) = parse_input_run(body).unwrap();
        assert!(
            header.retransmit,
            "idle retry must request a replacement acknowledgement"
        );
        assert_eq!(header.base_seq, 1);
        assert_eq!(
            entries
                .map(|entry| entry.payload.to_vec())
                .collect::<Vec<_>>(),
            [build::press('a')]
        );
        retries += 1;
    }
    assert_eq!(retries, 2, "input unanswered goes on the stream too");
    let lane = merkur_e2e::lane_for_channel(CHANNEL_CTRL).unwrap();
    let ack = encode_proto_frame(MSG_TYPE_INPUT_ACK, &1u32.to_be_bytes());
    let mut packet = vec![CHANNEL_CTRL];
    packet.extend(daemon.seal_datagram(lane, &ack).unwrap());
    h.session.handle(
        deadline + 1,
        Event::Datagram {
            conn: h.interactive,
            payload: &packet,
        },
        &mut h.entropy,
    );
    assert!(h.session.outbox.is_empty());
    assert_eq!(h.session.input_retry.deadline(), None);
}

#[test]
fn a_tunnel_session_takes_the_first_tunnel_ready_of_its_noise_session_and_a_terminal_none() {
    use merkur_wire::protocol::{MSG_TYPE_TUNNEL_READY, MSG_TYPE_TUNNEL_SUPERSEDED};
    use merkur_wire::tunnel::{FlowSet, SessionPurpose, TunnelReady};
    let (mut harness, mut daemon) = ready();
    let held = TunnelReady {
        highest: 4,
        held: FlowSet::new(vec![4]).unwrap(),
    };
    let lane = merkur_e2e::lane_for_channel(CHANNEL_CTRL).unwrap();
    let mut deliver = |harness: &mut Harness, frame: &[u8], at: u64| {
        let sealed = daemon.seal_stream(lane, frame).unwrap();
        harness.session.handle(
            at,
            Event::Reliable {
                conn: harness.interactive,
                source: DAEMON_ATTACHMENT,
                channel: CHANNEL_CTRL,
                payload: &sealed,
            },
            &mut harness.entropy,
        );
        drain(&mut harness.session)
    };
    let frame = encode_proto_frame(MSG_TYPE_TUNNEL_READY, &held.encode());
    assert!(deliver(&mut harness, &frame, NOW + 60).is_empty());
    assert_eq!(
        harness.session.take_tunnel_ready(),
        None,
        "a terminal session"
    );
    harness.session.config.purpose = SessionPurpose::Tunnel;
    let flows = harness.session.flows().unwrap();
    assert!(
        deliver(&mut harness, &frame, NOW + 61).is_empty(),
        "no host output"
    );
    assert_eq!(harness.session.take_tunnel_ready(), Some((held, flows)));
    deliver(&mut harness, &frame, NOW + 62);
    assert_eq!(
        harness.session.take_tunnel_ready(),
        None,
        "the copy a later link carries"
    );
    let closing = deliver(
        &mut harness,
        &encode_proto_frame(MSG_TYPE_TUNNEL_SUPERSEDED, &[]),
        NOW + 63,
    );
    assert!(
        closing.contains(&Action::Status(Status::Closed(CloseReason::Superseded))),
        "{closing:?}"
    );
    // A carrier loss after that recovers nothing: no resume, no issuance.
    harness.session.handle(
        NOW + 64,
        Event::Closed {
            conn: harness.interactive,
            egress_budget: false,
        },
        &mut harness.entropy,
    );
    let after = drain(&mut harness.session);
    assert!(
        !after.iter().any(|action| matches!(
            action,
            Action::RequestIssuance(_) | Action::RequestResume(_) | Action::Dial { .. }
        )),
        "{after:?}"
    );
}

#[test]
fn a_release_leaves_sealed_on_ctrl() {
    use merkur_wire::protocol::MSG_TYPE_FLOW_RELEASE;
    use merkur_wire::tunnel::FlowSet;
    let (mut harness, mut daemon) = ready();
    let released = FlowSet::new(vec![2, 9]).unwrap();
    assert!(
        !harness.session.release_flows(&released) && harness.session.flows().is_none(),
        "a terminal session holds no flows"
    );
    harness.session.config.purpose = merkur_wire::tunnel::SessionPurpose::Tunnel;
    assert!(harness.session.release_flows(&released));
    assert_eq!(
        ctrl_frame(
            &mut daemon,
            &drain(&mut harness.session),
            harness.interactive
        ),
        encode_proto_frame(MSG_TYPE_FLOW_RELEASE, &released.encode())
    );
    assert!(harness.session.flows().is_some());
}
