use std::collections::VecDeque;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use super::{
    DATA_MAX_BYTES, Delivery, Flow, FlowState, FlowViolation, INITIAL_WINDOW, ITEM_HEADER_BYTES,
    RECORD_PLAINTEXT_MAX_BYTES, ResetCode, SegmentId, SegmentRefused, Target, WINDOW_FLOOR,
    genesis_target, reset_record,
};

/// Segment `number` of the first session.
fn seg(number: u64) -> SegmentId {
    SegmentId { session: 0, number }
}

const LOCAL: Target = Target::Connect {
    address: IpAddr::V4(Ipv4Addr::LOCALHOST),
    port: 5173,
};
/// `LOCAL`'s OPEN: a 3-byte item header, then kind, family, four octets and the port.
const LOCAL_OPEN_BYTES: u64 = 3 + 8;
/// A CREDIT item: a 3-byte header and its 12-byte body.
const CREDIT_BYTES: usize = 15;

/// Every record `from` has now, in order.
fn drain(from: &mut Flow) -> Vec<Vec<u8>> {
    let mut records = Vec::new();
    let mut record = Vec::new();
    while from.next_plaintext(&mut record) {
        assert!(record.len() <= RECORD_PLAINTEXT_MAX_BYTES);
        records.push(record.clone());
    }
    records
}

#[derive(Debug, Default, PartialEq, Eq)]
struct Received {
    open: Option<Target>,
    data: Vec<u8>,
    ended: bool,
    reset: Option<ResetCode>,
}

/// Hand `records` of segment `segment` to `to`, delivering everything at once.
fn feed(
    to: &mut Flow,
    segment: u64,
    records: &[Vec<u8>],
    got: &mut Received,
) -> Result<(), FlowViolation> {
    for record in records {
        let mut last = None;
        to.receive(seg(segment), record, &mut |delivery| match delivery {
            Delivery::Open { target, end } => {
                got.open = Some(target);
                last = Some(end);
            }
            Delivery::Data { bytes, end } => {
                got.data.extend_from_slice(bytes);
                last = Some(end);
            }
            Delivery::End { end } => {
                got.ended = true;
                last = Some(end);
            }
            Delivery::Reset(code) => got.reset = Some(code),
        })?;
        if let Some(end) = last {
            to.delivered(end);
        }
    }
    Ok(())
}

/// A client and a daemon with their first segments begun: each side's segment 1.
fn pair() -> (Flow, Flow) {
    let mut client = Flow::open(LOCAL);
    let mut daemon = Flow::accept();
    assert_eq!(client.start_segment(), 0);
    assert_eq!(daemon.start_segment(), 0);
    daemon.begin_segment(seg(1), 0).unwrap();
    client.begin_segment(seg(1), 0).unwrap();
    (client, daemon)
}

/// A client flow to `target` with its first segment started.
fn client_of(target: Target) -> Flow {
    let mut flow = Flow::open(target);
    flow.start_segment();
    flow
}

#[test]
fn a_flow_opens_carries_both_directions_and_completes_on_both_ends() {
    let (mut client, mut daemon) = pair();
    let mut at_daemon = Received::default();
    let mut at_client = Received::default();
    assert_eq!(client.push_data(b"GET / HTTP/1.1\r\n\r\n"), 18);
    client.push_end();
    let genesis = drain(&mut client);
    assert_eq!(genesis_target(&genesis[0]), Some(LOCAL));
    feed(&mut daemon, 1, &genesis, &mut at_daemon).unwrap();
    assert_eq!(at_daemon.open, Some(LOCAL));
    assert_eq!(at_daemon.data, b"GET / HTTP/1.1\r\n\r\n");
    assert!(at_daemon.ended);

    daemon.push_data(b"HTTP/1.1 200 OK\r\n\r\n");
    daemon.push_end();
    feed(&mut client, 1, &drain(&mut daemon), &mut at_client).unwrap();
    assert_eq!(at_client.data, b"HTTP/1.1 200 OK\r\n\r\n");
    assert!(at_client.ended);
    assert_eq!(
        client.state(),
        FlowState::Open,
        "the client delivered the daemon's END but has not yet told it so"
    );
    feed(&mut daemon, 1, &drain(&mut client), &mut at_daemon).unwrap();
    assert_eq!(client.state(), FlowState::Complete);
    assert_eq!(daemon.state(), FlowState::Complete);
}

#[test]
fn an_end_is_complete_only_once_its_last_credit_is_out() {
    let (mut client, mut daemon) = pair();
    client.push_end();
    let mut at_daemon = Received::default();
    feed(&mut daemon, 1, &drain(&mut client), &mut at_daemon).unwrap();
    daemon.push_end();
    let mut at_client = Received::default();
    feed(&mut client, 1, &drain(&mut daemon), &mut at_client).unwrap();
    // The client's END is acknowledged and it delivered the daemon's: one CREDIT remains.
    assert!(client.has_output());
    assert_eq!(client.state(), FlowState::Open);
    drain(&mut client);
    assert_eq!(client.state(), FlowState::Complete);
}

#[test]
fn a_sender_stays_inside_the_window_its_receiver_granted() {
    let (mut client, mut daemon) = pair();
    let payload = vec![7; 1 << 20];
    let taken = client.push_data(&payload);
    assert!(taken < usize::try_from(INITIAL_WINDOW).unwrap());
    assert_eq!(client.room(), 0);
    let mut at_daemon = Received::default();
    feed(&mut daemon, 1, &drain(&mut client), &mut at_daemon).unwrap();
    assert_eq!(
        at_daemon.data.len(),
        taken,
        "everything queued fits the window"
    );
    daemon.set_window(4 << 20);
    let mut at_client = Received::default();
    feed(&mut client, 1, &drain(&mut daemon), &mut at_client).unwrap();
    assert_eq!(client.push_data(&payload[taken..]), payload.len() - taken);
}

#[test]
fn a_window_below_the_floor_is_the_floor_and_the_flow_keeps_moving() {
    let (mut client, mut daemon) = pair();
    daemon.set_window(1);
    let payload: Vec<u8> = (0..2_000_000_u32)
        .map(|i| u8::try_from(i % 251).unwrap())
        .collect();
    let mut queued = 0;
    let mut at_daemon = Received::default();
    let mut at_client = Received::default();
    for _ in 0..10_000 {
        queued += client.push_data(&payload[queued..]);
        feed(&mut daemon, 1, &drain(&mut client), &mut at_daemon).unwrap();
        feed(&mut client, 1, &drain(&mut daemon), &mut at_client).unwrap();
        if at_daemon.data.len() == payload.len() {
            break;
        }
    }
    assert!(
        at_daemon.data == payload,
        "a one-byte window wedged the flow"
    );
    assert!(u64::from(WINDOW_FLOOR) <= INITIAL_WINDOW);
}

#[test]
fn what_a_sender_keeps_is_bounded_by_itself_whatever_the_window() {
    let (mut client, mut daemon) = pair();
    daemon.set_window(u32::MAX);
    let mut at_client = Received::default();
    feed(&mut client, 1, &drain(&mut daemon), &mut at_client).unwrap();
    let taken = client.push_data(&vec![1; 200 << 20]);
    assert!(taken <= 64 << 20, "kept {taken} bytes unacknowledged");
}

#[test]
fn small_pushes_join_the_last_unsent_item_and_never_one_a_segment_wrote() {
    let (mut client, mut daemon) = pair();
    for byte in 0..100_u8 {
        client.push_data(&[byte]);
    }
    let records = drain(&mut client);
    assert_eq!(records.len(), 1);
    // CREDIT, OPEN, then one DATA item of all 100 bytes.
    assert_eq!(
        records[0].len(),
        CREDIT_BYTES + usize::try_from(LOCAL_OPEN_BYTES).unwrap() + ITEM_HEADER_BYTES + 100
    );
    client.push_data(b"x");
    let after = drain(&mut client);
    assert_eq!(
        after[0].len(),
        ITEM_HEADER_BYTES + 1,
        "a written item never grows"
    );
    let mut at_daemon = Received::default();
    feed(&mut daemon, 1, &records, &mut at_daemon).unwrap();
    feed(&mut daemon, 1, &after, &mut at_daemon).unwrap();
    assert_eq!(at_daemon.data.len(), 101);
}

#[test]
fn a_sender_stopped_by_its_own_bounds_is_credited_below_an_eighth_of_the_window() {
    let (mut client, mut daemon) = pair();
    let mut at_daemon = Received::default();
    let mut at_client = Received::default();
    feed(&mut daemon, 1, &drain(&mut client), &mut at_daemon).unwrap();
    feed(&mut client, 1, &drain(&mut daemon), &mut at_client).unwrap();
    assert!(!client.blocked(), "nothing unacknowledged: nothing to tell");
    client.push_data(&[1; 1000]);
    let data = drain(&mut client);
    assert!(client.blocked());
    assert!(!client.blocked(), "once a stall");
    // The daemon has the data but not yet delivered it: it credits on its next delivery.
    let mut pending = Vec::new();
    for record in &data {
        daemon
            .receive(seg(1), record, &mut |delivery| {
                if let Delivery::Data { end, .. } = delivery {
                    pending.push(end);
                }
            })
            .unwrap();
    }
    feed(&mut daemon, 1, &drain(&mut client), &mut at_daemon).unwrap();
    assert!(
        !daemon.has_output(),
        "1000 bytes is under an eighth of the window"
    );
    daemon.delivered(pending[0]);
    assert!(
        daemon.has_output(),
        "the blocked sender is credited at once"
    );
    feed(&mut client, 1, &drain(&mut daemon), &mut at_client).unwrap();
    client.push_data(&[2; 10]);
    drain(&mut client);
    assert!(client.blocked(), "an acknowledgment ended the stall");
}

#[test]
fn a_record_past_the_granted_window_is_a_violation() {
    let (mut client, mut daemon) = pair();
    client.push_data(&vec![1; usize::try_from(INITIAL_WINDOW).unwrap()]);
    let mut records = drain(&mut client);
    let mut forged = vec![0x02];
    forged.extend_from_slice(&u16::try_from(DATA_MAX_BYTES).unwrap().to_be_bytes());
    forged.extend_from_slice(&vec![9; DATA_MAX_BYTES]);
    records.push(forged);
    let mut at_daemon = Received::default();
    assert_eq!(
        feed(&mut daemon, 1, &records, &mut at_daemon),
        Err(FlowViolation)
    );
}

#[test]
fn a_successor_segment_resends_from_the_acknowledged_offset_and_each_byte_arrives_once() {
    let (mut client, mut daemon) = pair();
    let payload: Vec<u8> = (0..100_000_u32)
        .map(|i| u8::try_from(i % 251).unwrap())
        .collect();
    let taken = client.push_data(&payload);
    let first = drain(&mut client);
    let mut at_daemon = Received::default();
    // The carrier dies after three records: the daemon delivered them, and its CREDIT was lost.
    feed(&mut daemon, 1, &first[..3], &mut at_daemon).unwrap();
    assert!(!at_daemon.data.is_empty() && at_daemon.data.len() < taken);
    let start = client.start_segment();
    assert_eq!(start, 0, "nothing was acknowledged");
    daemon.begin_segment(seg(2), start).unwrap();
    feed(&mut daemon, 2, &drain(&mut client), &mut at_daemon).unwrap();
    assert_eq!(at_daemon.data, payload[..taken]);
}

#[test]
fn a_gap_or_an_older_segment_is_refused_and_the_current_one_stays() {
    let (mut client, mut daemon) = pair();
    client.push_data(b"abc");
    let mut at_daemon = Received::default();
    feed(&mut daemon, 1, &drain(&mut client), &mut at_daemon).unwrap();
    assert_eq!(
        daemon.begin_segment(seg(5), 1 << 20),
        Err(SegmentRefused::Gap)
    );
    assert_eq!(
        daemon.begin_segment(seg(1), 0),
        Err(SegmentRefused::Superseded)
    );
    // Segment 1 is still current: its next record is read.
    client.push_data(b"def");
    feed(&mut daemon, 1, &drain(&mut client), &mut at_daemon).unwrap();
    assert_eq!(at_daemon.data, b"abcdef");
    assert_eq!(daemon.state(), FlowState::Open);
}

#[test]
fn a_record_of_a_superseded_segment_changes_nothing() {
    let (mut client, mut daemon) = pair();
    client.push_data(&[1; 30]);
    let stale = drain(&mut client);
    daemon.begin_segment(seg(2), 0).unwrap();
    let mut at_daemon = Received::default();
    feed(&mut daemon, 1, &stale, &mut at_daemon).unwrap();
    assert_eq!(at_daemon, Received::default());
    feed(&mut daemon, 2, &stale, &mut at_daemon).unwrap();
    assert_eq!(at_daemon.data, [1; 30]);
}

#[test]
fn a_resend_that_does_not_end_on_an_item_boundary_is_a_violation() {
    let (mut client, mut daemon) = pair();
    client.push_data(b"abcdef");
    let mut at_daemon = Received::default();
    feed(&mut daemon, 1, &drain(&mut client), &mut at_daemon).unwrap();
    // The daemon received the OPEN (offset 0..11) and `abcdef` (11..20). A segment starting
    // inside that DATA item, whose first item runs past 20, straddles the received offset.
    daemon.begin_segment(seg(2), 15).unwrap();
    let mut item = vec![0x02, 0, 3];
    item.extend_from_slice(b"xyz");
    assert_eq!(
        feed(&mut daemon, 2, &[item], &mut at_daemon),
        Err(FlowViolation)
    );
}

fn credit(delivered: u64, window: u32) -> Vec<u8> {
    let mut item = vec![0x10, 0, 12];
    item.extend_from_slice(&delivered.to_be_bytes());
    item.extend_from_slice(&window.to_be_bytes());
    item
}

#[test]
fn a_credit_off_an_item_boundary_or_past_what_was_written_is_a_violation() {
    for delivered in [1_u64, 1 << 30] {
        let (mut client, mut daemon) = pair();
        client.push_data(b"abcdef");
        let mut at_daemon = Received::default();
        feed(&mut daemon, 1, &drain(&mut client), &mut at_daemon).unwrap();
        let mut at_client = Received::default();
        assert_eq!(
            feed(&mut client, 1, &[credit(delivered, 1024)], &mut at_client),
            Err(FlowViolation),
            "delivered {delivered}"
        );
    }
}

#[test]
fn a_credit_below_the_acknowledged_offset_is_stale_and_changes_nothing() {
    let (mut client, mut daemon) = pair();
    client.push_data(b"abcdef");
    let mut at_daemon = Received::default();
    feed(&mut daemon, 1, &drain(&mut client), &mut at_daemon).unwrap();
    let mut at_client = Received::default();
    feed(&mut client, 1, &[credit(20, 1024)], &mut at_client).unwrap();
    feed(&mut client, 1, &[credit(5, 1024)], &mut at_client).unwrap();
    assert_eq!(
        client.start_segment(),
        20,
        "the successor starts where the peer delivered"
    );
}

#[test]
fn acknowledgments_across_a_successor_segment_walk_from_the_acknowledged_item() {
    let (mut client, mut daemon) = pair();
    daemon.set_window(64 << 20);
    let mut at_daemon = Received::default();
    let mut at_client = Received::default();
    feed(&mut client, 1, &drain(&mut daemon), &mut at_client).unwrap();
    let mut ends = Vec::new();
    for chunk in 0..40_u8 {
        assert_eq!(
            client.push_data(&vec![chunk; DATA_MAX_BYTES]),
            DATA_MAX_BYTES
        );
        feed(&mut daemon, 1, &drain(&mut client), &mut at_daemon).unwrap();
        ends.push(LOCAL_OPEN_BYTES + (u64::from(chunk) + 1) * (DATA_MAX_BYTES as u64 + 3));
    }
    // The client restarts its segment before any CREDIT, then the CREDITs arrive one by one.
    assert_eq!(client.start_segment(), 0);
    for end in &ends[..10] {
        feed(&mut client, 1, &[credit(*end, 1 << 20)], &mut at_client).unwrap();
    }
    assert_eq!(client.start_segment(), ends[9]);
}

#[test]
fn only_a_daemon_receives_an_open_and_only_at_offset_zero() {
    let (mut client, mut daemon) = pair();
    let mut at_client = Received::default();
    assert_eq!(
        feed(
            &mut client,
            1,
            &drain(&mut client_of(LOCAL)),
            &mut at_client
        ),
        Err(FlowViolation),
        "a client is never opened"
    );
    let mut at_daemon = Received::default();
    feed(
        &mut daemon,
        1,
        &drain(&mut client_of(LOCAL)),
        &mut at_daemon,
    )
    .unwrap();
    // The same OPEN again, at the daemon's next offset.
    daemon.begin_segment(seg(2), LOCAL_OPEN_BYTES).unwrap();
    assert_eq!(
        feed(
            &mut daemon,
            2,
            &drain(&mut client_of(LOCAL)),
            &mut at_daemon
        ),
        Err(FlowViolation)
    );
}

#[test]
fn only_a_record_whose_first_counted_item_is_a_valid_open_is_a_genesis() {
    let (mut client, _) = pair();
    client.push_data(b"x");
    let genesis = drain(&mut client);
    assert_eq!(genesis_target(&genesis[0]), Some(LOCAL));
    let mut skipped_open = genesis[0].clone();
    skipped_open.drain(CREDIT_BYTES..CREDIT_BYTES + 11);
    assert_eq!(genesis_target(&skipped_open), None, "a CREDIT, then DATA");
    let mut reset = Vec::new();
    reset_record(ResetCode::UnknownFlow, &mut reset);
    assert_eq!(genesis_target(&reset), None, "a RESET is never a genesis");
    assert!(super::starts_with_reset(&reset));
    assert!(!super::starts_with_reset(&genesis[0]));
    assert_eq!(genesis_target(&[]), None);
    assert_eq!(genesis_target(&[0x10, 0, 12]), None, "a truncated CREDIT");
    let mut wide = genesis[0].clone();
    wide[CREDIT_BYTES + 5] = 10;
    assert_eq!(
        genesis_target(&wide),
        None,
        "an OPEN to a non-loopback address"
    );
}

#[test]
fn an_open_to_anything_but_loopback_does_not_decode() {
    for address in [
        IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1)),
        IpAddr::V6(Ipv6Addr::UNSPECIFIED),
        IpAddr::V4(Ipv4Addr::UNSPECIFIED),
    ] {
        let mut client = client_of(Target::Connect { address, port: 22 });
        let mut daemon = Flow::accept();
        daemon.begin_segment(seg(1), 0).unwrap();
        let mut got = Received::default();
        assert_eq!(
            feed(&mut daemon, 1, &drain(&mut client), &mut got),
            Err(FlowViolation),
            "{address}"
        );
    }
    let v6 = Target::Connect {
        address: IpAddr::V6(Ipv6Addr::LOCALHOST),
        port: 8080,
    };
    let mut daemon = Flow::accept();
    daemon.begin_segment(seg(1), 0).unwrap();
    let mut got = Received::default();
    feed(&mut daemon, 1, &drain(&mut client_of(v6.clone())), &mut got).unwrap();
    assert_eq!(got.open, Some(v6));
}

/// What the daemon decodes from a client's OPEN for `target`.
fn opened(target: Target) -> Result<Option<Target>, FlowViolation> {
    let mut daemon = Flow::accept();
    // A fresh flow takes its first segment.
    daemon
        .begin_segment(seg(1), 0)
        .map_err(|_refused| FlowViolation)?;
    let mut got = Received::default();
    feed(&mut daemon, 1, &drain(&mut client_of(target)), &mut got)?;
    Ok(got.open)
}

#[test]
fn an_exec_target_reaches_the_daemon_with_its_command_and_terminal() {
    use super::{COMMAND_MAX_BYTES, Exec, TERM_MAX_BYTES, Terminal};
    let piped = Target::Exec(Exec::new(b"git-upload-pack 'repo.git'".to_vec(), None).unwrap());
    assert_eq!(opened(piped.clone()), Ok(Some(piped)));
    assert_eq!(opened(Target::Ssh), Ok(Some(Target::Ssh)));
    let terminal = Terminal::new(120, 40, "xterm-256color".into()).unwrap();
    let longest = Target::Exec(Exec::new(vec![b'x'; COMMAND_MAX_BYTES], Some(terminal)).unwrap());
    assert_eq!(opened(longest.clone()), Ok(Some(longest)));

    assert_eq!(Exec::new(Vec::new(), None), None, "an empty command");
    assert_eq!(Exec::new(vec![b'x'; COMMAND_MAX_BYTES + 1], None), None);
    assert_eq!(Exec::new(b"a\0b".to_vec(), None), None, "a NUL");
    assert_eq!(Terminal::new(0, 24, "xterm".into()), None);
    assert_eq!(Terminal::new(80, 0, "xterm".into()), None);
    assert_eq!(Terminal::new(80, 24, String::new()), None);
    assert_eq!(Terminal::new(80, 24, "x".repeat(TERM_MAX_BYTES + 1)), None);
    assert_eq!(Terminal::new(80, 24, "xterm;rm".into()), None);
}

#[test]
fn a_malformed_exec_open_does_not_decode() {
    // A segment's first record written by hand: its CREDIT, then the OPEN item.
    let item = |body: &[u8]| {
        let mut record = vec![0x10, 0, 12];
        record.extend_from_slice(&0u64.to_be_bytes());
        record.extend_from_slice(&WINDOW_FLOOR.to_be_bytes());
        record.push(0x01);
        record.extend_from_slice(&u16::try_from(body.len()).unwrap().to_be_bytes());
        record.extend_from_slice(body);
        record
    };
    for body in [
        &[0x02, 0][..],                                // no command
        &[0x02, 2, b'l', b's'],                        // an unknown terminal flag
        &[0x02, 1, 0, 80, 0, 24, 5, b'x', b't', b'e'], // TERM cut short
        &[0x02, 1, 0, 0, 0, 24, 1, b'x', b'l', b's'],  // no columns
        &[0x02, 1, 0, 80, 0, 24, 1, b';', b'l', b's'], // a TERM byte outside its set
        &[0x02, 0, b'l', 0, b's'],                     // a NUL in the command
        &[0x03, 0],                                    // an SSH target with a body
        &[0x04, 0, b'l', b's'],                        // an unknown target kind
    ] {
        let mut daemon = Flow::accept();
        daemon.begin_segment(seg(1), 0).unwrap();
        let mut got = Received::default();
        assert_eq!(
            feed(&mut daemon, 1, &[item(body)], &mut got),
            Err(FlowViolation),
            "{body:?}"
        );
    }
}

#[test]
fn a_reset_ends_the_flow_on_both_ends_and_nothing_follows_it() {
    let (mut client, mut daemon) = pair();
    let mut at_daemon = Received::default();
    feed(&mut daemon, 1, &drain(&mut client), &mut at_daemon).unwrap();
    daemon.reset(ResetCode::Refused);
    let records = drain(&mut daemon);
    assert_eq!(records.len(), 1);
    assert_eq!(daemon.state(), FlowState::Reset(ResetCode::Refused));
    let mut at_client = Received::default();
    feed(&mut client, 1, &records, &mut at_client).unwrap();
    assert_eq!(at_client.reset, Some(ResetCode::Refused));
    assert_eq!(client.state(), FlowState::Reset(ResetCode::Refused));
    assert_eq!(client.room(), 0);
    assert!(!client.has_output());
}

#[test]
fn only_its_own_reset_or_a_completion_owes_the_peer_a_successor() {
    let (mut client, mut daemon) = pair();
    assert!(!daemon.owes_successor(), "an open flow sends as it goes");
    let mut at_daemon = Received::default();
    feed(&mut daemon, 1, &drain(&mut client), &mut at_daemon).unwrap();
    daemon.reset(ResetCode::Aborted);
    drain(&mut daemon);
    assert!(daemon.owes_successor(), "its RESET is sent again");
    let mut reset = Vec::new();
    reset_record(ResetCode::Aborted, &mut reset);
    let mut at_client = Received::default();
    feed(&mut client, 1, &[reset], &mut at_client).unwrap();
    assert!(!client.owes_successor(), "a RESET is never answered");
}

#[test]
fn a_reset_is_sent_again_on_every_successor_segment() {
    let (mut client, mut daemon) = pair();
    client.push_data(b"payload");
    client.push_end();
    let mut at_daemon = Received::default();
    feed(&mut daemon, 1, &drain(&mut client), &mut at_daemon).unwrap();
    daemon.reset(ResetCode::Aborted);
    // The daemon's RESET is lost with its segment.
    let _lost = drain(&mut daemon);
    assert!(!daemon.has_output());
    daemon.start_segment();
    let again = drain(&mut daemon);
    let mut at_client = Received::default();
    feed(&mut client, 1, &again, &mut at_client).unwrap();
    assert_eq!(client.state(), FlowState::Reset(ResetCode::Aborted));
}

#[test]
fn an_unknown_flow_answer_is_a_reset_and_never_a_completion() {
    let mut answer = Vec::new();
    reset_record(ResetCode::UnknownFlow, &mut answer);
    // Even with everything delivered and written, a daemon that no longer holds the flow lost
    // it: it may never have delivered this end's END.
    let (mut client, mut daemon) = pair();
    client.push_end();
    let mut at_daemon = Received::default();
    feed(&mut daemon, 1, &drain(&mut client), &mut at_daemon).unwrap();
    daemon.push_end();
    let mut at_client = Received::default();
    feed(&mut client, 1, &drain(&mut daemon), &mut at_client).unwrap();
    client.start_segment();
    client.begin_segment(seg(2), 0).unwrap();
    feed(
        &mut client,
        2,
        std::slice::from_ref(&answer),
        &mut at_client,
    )
    .unwrap();
    assert_eq!(client.state(), FlowState::Reset(ResetCode::UnknownFlow));
}

#[test]
fn malformed_items_are_violations_and_never_panic() {
    let cases: [&[u8]; 8] = [
        &[0x02],
        &[0x02, 0],
        &[0x02, 0, 5, 1],
        &[0x02, 0, 0],
        &[0x03, 0, 1, 0],
        &[0x7f, 0, 0],
        &[0x10, 0, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        &[0x11, 0, 4, 0, 0, 0, 99],
    ];
    for case in cases {
        let (_, mut daemon) = pair();
        let mut got = Received::default();
        assert_eq!(
            feed(&mut daemon, 1, &[case.to_vec()], &mut got),
            Err(FlowViolation),
            "{case:?}"
        );
    }
}

#[test]
fn a_new_sessions_segments_are_newer_whatever_their_numbers() {
    let (mut client, mut daemon) = pair();
    for number in 2..=40 {
        client.start_segment();
        daemon.begin_segment(seg(number), 0).unwrap();
    }
    let next = SegmentId {
        session: 1,
        number: 1,
    };
    assert_eq!(daemon.begin_segment(next, 0), Ok(()));
    assert_eq!(
        daemon.begin_segment(seg(41), 0),
        Err(SegmentRefused::Superseded),
        "a segment of the session before is older"
    );
}

#[test]
fn a_complete_flow_ignores_a_reset_that_crossed_its_last_credit() {
    let (mut client, mut daemon) = pair();
    client.push_end();
    let mut at_daemon = Received::default();
    feed(&mut daemon, 1, &drain(&mut client), &mut at_daemon).unwrap();
    daemon.push_end();
    let mut at_client = Received::default();
    feed(&mut client, 1, &drain(&mut daemon), &mut at_client).unwrap();
    drain(&mut client);
    assert_eq!(client.state(), FlowState::Complete);
    let mut reset = Vec::new();
    reset_record(ResetCode::Aborted, &mut reset);
    feed(&mut client, 1, &[reset], &mut at_client).unwrap();
    assert_eq!(client.state(), FlowState::Complete);
}

#[test]
fn a_reset_after_both_ends_were_exchanged_changes_nothing() {
    let (mut client, mut daemon) = pair();
    client.push_end();
    let mut at_daemon = Received::default();
    feed(&mut daemon, 1, &drain(&mut client), &mut at_daemon).unwrap();
    daemon.push_end();
    drain(&mut daemon);
    daemon.reset(ResetCode::Aborted);
    assert!(!daemon.has_output());
    assert_eq!(
        daemon.state(),
        FlowState::Open,
        "it waits for the client's last CREDIT"
    );
}

#[test]
fn a_reset_flow_keeps_nothing_and_its_successor_starts_where_the_peer_received() {
    let (mut client, mut daemon) = pair();
    client.push_data(&vec![3; 200_000]);
    let first = drain(&mut client);
    let mut at_daemon = Received::default();
    feed(&mut daemon, 1, &first[..2], &mut at_daemon).unwrap();
    let mut at_client = Received::default();
    feed(&mut client, 1, &drain(&mut daemon), &mut at_client).unwrap();
    assert!(client.unacknowledged() > 0);
    client.reset(ResetCode::Aborted);
    assert_eq!(
        client.unacknowledged(),
        0,
        "a reset flow keeps nothing to resend"
    );
    let _lost = drain(&mut client);
    let start = client.start_segment();
    daemon.begin_segment(seg(2), start).unwrap();
    feed(&mut daemon, 2, &drain(&mut client), &mut at_daemon).unwrap();
    assert_eq!(daemon.state(), FlowState::Reset(ResetCode::Aborted));
}

#[test]
fn a_granted_window_below_the_floor_counts_as_the_floor() {
    let (mut client, mut daemon) = pair();
    // The client spends the initial window, and the daemon delivers all of it.
    client.push_data(&vec![5; 1 << 20]);
    assert_eq!(client.room(), 0);
    let mut at_daemon = Received::default();
    feed(&mut daemon, 1, &drain(&mut client), &mut at_daemon).unwrap();
    let delivered = LOCAL_OPEN_BYTES
        + at_daemon.data.len() as u64
        + (at_daemon.data.len() as u64).div_ceil(DATA_MAX_BYTES as u64) * 3;
    // A peer granting a one-byte window still lets a floor's worth through.
    let mut at_client = Received::default();
    feed(&mut client, 1, &[credit(delivered, 1)], &mut at_client).unwrap();
    let room = client.room();
    let floor = usize::try_from(WINDOW_FLOOR).unwrap();
    assert!(room > floor - 64 && room < floor, "room {room}");
}

/// xorshift64*: the simulation's only randomness, fixed by its seed.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }

    fn below(&mut self, bound: u64) -> u64 {
        self.next() % bound
    }

    fn byte(&mut self) -> u8 {
        self.next().to_le_bytes()[0]
    }
}

enum Message {
    /// A successor segment: its id and record 0's offset.
    Begin(SegmentId, u64),
    Record(Vec<u8>),
}

/// One direction in flight, any tail of which a cut loses.
#[derive(Default)]
struct Wire {
    messages: VecDeque<Message>,
    segment: SegmentId,
}

impl Default for SegmentId {
    fn default() -> Self {
        seg(0)
    }
}

struct End {
    flow: Flow,
    payload: Vec<u8>,
    queued: usize,
    got: Received,
    /// Delivered ends the application has not confirmed yet.
    pending: VecDeque<u64>,
    /// The segment the next records belong to.
    reading: SegmentId,
}

impl End {
    fn new(flow: Flow, payload: Vec<u8>) -> Self {
        Self {
            flow,
            payload,
            queued: 0,
            got: Received::default(),
            pending: VecDeque::new(),
            reading: seg(0),
        }
    }

    fn write(&mut self, wire: &mut Wire, rng: &mut Rng) {
        if self.queued < self.payload.len() {
            let want = usize::try_from(rng.below(40_000) + 1).unwrap();
            let last = (self.queued + want).min(self.payload.len());
            self.queued += self.flow.push_data(&self.payload[self.queued..last]);
        } else {
            self.flow.push_end();
        }
        let mut record = Vec::new();
        for _ in 0..rng.below(6) {
            if !self.flow.next_plaintext(&mut record) {
                break;
            }
            wire.messages.push_back(Message::Record(record.clone()));
        }
    }

    /// Cut the outbound segment: whatever is in flight is lost, and a successor starts.
    fn cut(&mut self, wire: &mut Wire) {
        wire.messages.clear();
        wire.segment.number += 1;
        let start = self.flow.start_segment();
        wire.messages.push_back(Message::Begin(wire.segment, start));
    }

    /// A new session: its segment numbers start again, under the receiver's next session.
    fn reauthenticate(&mut self, wire: &mut Wire) {
        wire.segment = SegmentId {
            session: wire.segment.session + 1,
            number: 0,
        };
        self.cut(wire);
    }

    fn read(&mut self, wire: &mut Wire, rng: &mut Rng) {
        for _ in 0..rng.below(8) {
            let Some(message) = wire.messages.pop_front() else {
                break;
            };
            match message {
                Message::Begin(segment, start) => {
                    self.flow
                        .begin_segment(segment, start)
                        .expect("a successor never leaves a gap");
                    self.reading = segment;
                }
                Message::Record(record) => {
                    let got = &mut self.got;
                    let pending = &mut self.pending;
                    self.flow
                        .receive(self.reading, &record, &mut |delivery| match delivery {
                            Delivery::Open { target, end } => {
                                got.open = Some(target);
                                pending.push_back(end);
                            }
                            Delivery::Data { bytes, end } => {
                                got.data.extend_from_slice(bytes);
                                pending.push_back(end);
                            }
                            Delivery::End { end } => {
                                got.ended = true;
                                pending.push_back(end);
                            }
                            Delivery::Reset(code) => got.reset = Some(code),
                        })
                        .expect("an honest peer never violates the flow layer");
                }
            }
        }
        // The application writes some of what it was handed.
        for _ in 0..rng.below(4) {
            let Some(end) = self.pending.pop_front() else {
                break;
            };
            self.flow.delivered(end);
        }
    }

    fn done(&self) -> bool {
        self.flow.state() != FlowState::Open && !self.flow.has_output()
    }
}

#[test]
fn across_cut_segments_and_lost_credits_every_byte_arrives_once_and_both_ends_finish() {
    for seed in 1..=96_u64 {
        let mut rng = Rng(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15));
        let size = |rng: &mut Rng| usize::try_from(rng.below(600_000)).unwrap();
        let up: Vec<u8> = (0..size(&mut rng)).map(|_| rng.byte()).collect();
        let down: Vec<u8> = (0..size(&mut rng)).map(|_| rng.byte()).collect();
        let mut client = End::new(Flow::open(LOCAL), up.clone());
        let mut daemon = End::new(Flow::accept(), down.clone());
        daemon
            .flow
            .set_window(u32::try_from(rng.below(1 << 20)).unwrap());
        // A third of the runs abort partway, from one end or the other.
        let abort = match seed % 3 {
            0 => Some((rng.below(80_000), seed % 2 == 0)),
            _ => None,
        };
        let (mut upstream, mut downstream) = (Wire::default(), Wire::default());
        client.cut(&mut upstream);
        daemon.cut(&mut downstream);
        let mut steps = 0_u64;
        while !(client.done() && daemon.done()) {
            steps += 1;
            assert!(steps < 1_600_000, "seed {seed} did not converge");
            if let Some((at, by_client)) = abort
                && steps == at
            {
                let end = if by_client { &mut client } else { &mut daemon };
                end.flow.reset(ResetCode::Aborted);
            }
            match rng.below(400) {
                0 => {
                    client.reauthenticate(&mut upstream);
                    daemon.reauthenticate(&mut downstream);
                }
                1..=4 => client.cut(&mut upstream),
                5..=8 => daemon.cut(&mut downstream),
                9..=120 => client.write(&mut upstream, &mut rng),
                121..=232 => daemon.write(&mut downstream, &mut rng),
                233..=316 => daemon.read(&mut upstream, &mut rng),
                _ => client.read(&mut downstream, &mut rng),
            }
        }
        assert!(
            up.starts_with(&daemon.got.data),
            "seed {seed}: upstream bytes differ"
        );
        assert!(
            down.starts_with(&client.got.data),
            "seed {seed}: downstream bytes differ"
        );
        match (client.flow.state(), daemon.flow.state()) {
            (FlowState::Complete, FlowState::Complete) => {
                assert!(
                    abort.is_none_or(|(at, _)| at > steps) || client.got.ended,
                    "seed {seed}"
                );
                assert_eq!(daemon.got.open, Some(LOCAL), "seed {seed}");
                assert!(
                    daemon.got.data == up && client.got.data == down,
                    "seed {seed}"
                );
            }
            (FlowState::Reset(ResetCode::Aborted), FlowState::Reset(ResetCode::Aborted)) => {
                assert!(abort.is_some(), "seed {seed} reset without an abort");
            }
            other => panic!("seed {seed}: the ends disagree on how the flow ended: {other:?}"),
        }
    }
}
