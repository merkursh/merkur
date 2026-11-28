//! The same targets run as bounded unit tests and coverage-guided Bolero campaigns.
use merkur_wire::{input_record, protocol::*};

mod seeds {
    include!("seeds.rs");
}
mod bounded {
    include!("bounded.rs");
}
use bounded::bounded;
#[path = "signaling.rs"]
mod signaling;

#[test]
fn fuzz_wire() {
    let focus = [(input_record::KIND_FOCUS << 5) | 1];
    let input_run = encode_probed_input_run(1, false, Some(7), None, &[(&focus, false)]);
    let seeds = vec![
        (
            "encoder-proto",
            encode_proto_frame(MSG_TYPE_INPUT_RUN, &input_run[PROTO_HEADER_BYTES..]),
        ),
        (
            "encoder-hello",
            encode_data_handshake_frame(DataHandshakeKind::Hello, &[3; DATA_HANDSHAKE_NONCE_BYTES])
                .to_vec(),
        ),
        (
            "encoder-ack",
            encode_data_handshake_frame(DataHandshakeKind::Ack, &[3; DATA_HANDSHAKE_NONCE_BYTES])
                .to_vec(),
        ),
        (
            "encoder-input-run-body",
            input_run[PROTO_HEADER_BYTES..].to_vec(),
        ),
        ("encoder-input-record", focus.to_vec()),
    ];
    seeds::persist(&seeds);
    let check = |bytes: &[u8]| {
        // Valid frames reach the deeper parsers even from an empty corpus.
        let kind = bytes.first().copied().unwrap_or(MSG_TYPE_INPUT_RUN);
        let proto = encode_proto_frame(kind, bytes);
        assert_eq!(decode_proto_frame(&proto), Some((kind, bytes)));
        let mut nonce = [0; DATA_HANDSHAKE_NONCE_BYTES];
        let copied = bytes.len().min(nonce.len());
        nonce[..copied].copy_from_slice(&bytes[..copied]);
        for handshake in [DataHandshakeKind::Hello, DataHandshakeKind::Ack] {
            let encoded = encode_data_handshake_frame(handshake, &nonce);
            assert_eq!(
                decode_data_handshake_frame(&encoded),
                Some((handshake, nonce))
            );
        }
        let focus = [(input_record::KIND_FOCUS << 5) | (kind & 1)];
        let entries: Vec<_> = (0..usize::from(kind % 32 + 1))
            .map(|index| (&focus[..], index % 2 == 0))
            .collect();
        let probe = (kind & 2 != 0).then_some(u64::from(kind));
        let geometry = (kind & 4 != 0).then(|| {
            let mut resize = [0; RESIZE_BYTES];
            resize[..8].copy_from_slice(&[0, 80, 0, 24, 0, 0, 0, kind | 1]);
            RunGeometry::new(u32::from(kind), MSG_TYPE_RESIZE, &resize).expect("a resize")
        });
        let encoded = encode_probed_input_run(1, kind & 1 != 0, probe, geometry, &entries);
        let (header, parsed) =
            parse_input_run(&encoded[PROTO_HEADER_BYTES..]).expect("bounded canonical input run");
        assert_eq!(header.probe, probe);
        assert_eq!(header.geometry, geometry);
        assert_eq!(header.count as usize, entries.len());
        for (parsed, expected) in parsed.zip(entries) {
            assert_eq!(parsed.payload, expected.0);
            assert_eq!(parsed.shadow_modelled, expected.1);
        }
        if let Some((kind, body)) = decode_proto_frame(bytes) {
            assert_eq!(encode_proto_frame(kind, body), bytes);
            let mut trailing = bytes.to_vec();
            trailing.push(0);
            assert!(decode_proto_frame(&trailing).is_none());
            assert!(decode_proto_frame(&bytes[..bytes.len() - 1]).is_none());
        }
        if let Some((kind, nonce)) = decode_data_handshake_frame(bytes) {
            assert_eq!(encode_data_handshake_frame(kind, &nonce), bytes);
        }
        assert_eq!(
            input_record::validate(bytes),
            input_record::decode(bytes).is_some()
        );
        if let Some((header, entries)) = parse_input_run(bytes) {
            let entries: Vec<_> = entries
                .map(|entry| {
                    assert!(input_record::decode(entry.payload).is_some());
                    (entry.payload, entry.shadow_modelled)
                })
                .collect();
            assert_eq!(entries.len(), usize::from(header.count));
            let encoded = encode_probed_input_run(
                header.base_seq,
                header.retransmit,
                header.probe,
                header.geometry,
                &entries,
            );
            assert_eq!(&encoded[PROTO_HEADER_BYTES..], bytes);
            let mut trailing = bytes.to_vec();
            trailing.push(0);
            assert!(parse_input_run(&trailing).is_none());
            assert!(parse_input_run(&bytes[..bytes.len() - 1]).is_none());
        }
    };
    for (_, seed) in &seeds {
        check(seed);
    }
    bolero::check!().with_max_len(4096).for_each(check);
}

/// The exec stream (§13.7) as a peer writes it, read by both ends in pieces of a size the input
/// chooses: neither panics, every header step takes a byte of the input it is given, and the
/// streams, controls and violation it decodes are the same however the input is split.
#[test]
fn fuzz_exec_stream() {
    use merkur_wire::tunnel::exec::{
        Control, Exit, ExecViolation, From, Parser, Stream, data_header, exit, window,
    };
    type Decoded = (Vec<u8>, Vec<u8>, Vec<u8>, Vec<Control>, bool);
    let decode = |from: From, bytes: &[u8], chunk: usize| -> Result<Decoded, ExecViolation> {
        let mut parser = Parser::new(from);
        let (mut stdin, mut stdout, mut stderr, mut controls) =
            (Vec::new(), Vec::new(), Vec::new(), Vec::new());
        for mut piece in bytes.chunks(chunk) {
            while !piece.is_empty() {
                if let Some((stream, left)) = parser.data() {
                    let (taken, rest) = piece.split_at(left.min(piece.len()));
                    match stream {
                        Stream::Stdin => stdin.extend_from_slice(taken),
                        Stream::Stdout => stdout.extend_from_slice(taken),
                        Stream::Stderr => stderr.extend_from_slice(taken),
                    }
                    parser.took(taken.len());
                    piece = rest;
                } else {
                    let (taken, control) = parser.header(piece)?;
                    assert!(taken > 0, "a header step takes a byte");
                    controls.extend(control);
                    piece = piece.get(taken..).unwrap_or_default();
                }
            }
        }
        Ok((stdin, stdout, stderr, controls, parser.may_end()))
    };
    let frame = |stream: Stream, body: &[u8]| {
        let mut bytes = data_header(stream, body.len()).to_vec();
        bytes.extend_from_slice(body);
        bytes
    };
    let mut daemon = vec![5];
    daemon.extend(frame(Stream::Stdout, b"out"));
    daemon.extend(frame(Stream::Stderr, b"err"));
    daemon.extend(exit(Exit::Status(3)));
    let mut client = vec![2];
    client.extend(frame(Stream::Stdin, b"ls\n"));
    client.extend(window(80, 24));
    seeds::persist(&[
        ("encoder-exec-daemon", daemon),
        ("encoder-exec-client", client),
    ]);
    let check = |input: &[u8]| {
        let Some((&split, bytes)) = input.split_first() else {
            return;
        };
        let chunk = usize::from(split % 32) + 1;
        for from in [From::Client, From::Daemon] {
            assert_eq!(
                decode(from, bytes, bytes.len().max(1)),
                decode(from, bytes, chunk),
                "{from:?} split in {chunk}"
            );
        }
    };
    bolero::check!().with_max_len(4096).for_each(check);
}

/// The flow layer (`session-wire-spec.md` §13.5) run by a program a peer chose, at a daemon's
/// end past a real genesis and at a client's end. Each op is a record of the current segment, a
/// new segment at a chosen offset, a local push drained to the peer (so CREDITs can name what
/// was written), an application confirmation, a cut, or a window change. Neither end panics; each
/// delivered item starts exactly where the last ended and ends inside the largest window the end
/// can have granted; nothing is delivered after a reset; and a finished flow stays finished.
#[test]
fn fuzz_flow_items() {
    use merkur_wire::tunnel::flow::{
        Delivery, Flow, FlowState, INITIAL_WINDOW, ITEM_HEADER_BYTES, ResetCode, SegmentId, Target,
        WINDOW_FLOOR, reset_record,
    };
    use merkur_wire::tunnel::{FlowSet, TunnelReady};
    let local = Target::Connect {
        address: std::net::Ipv4Addr::LOCALHOST.into(),
        port: 5173,
    };
    let genesis = {
        let mut client = Flow::open(local.clone());
        client.start_segment();
        client.push_data(&[7; 40_000]);
        client.push_end();
        let mut records = Vec::new();
        let mut record = Vec::new();
        while client.next_plaintext(&mut record) {
            records.push(record.clone());
        }
        records
    };
    let program = |ops: &[(u8, Vec<u8>)]| {
        let mut bytes = Vec::new();
        for (op, payload) in ops {
            bytes.push(*op);
            bytes.extend_from_slice(&u16::try_from(payload.len()).expect("an op").to_be_bytes());
            bytes.extend_from_slice(payload);
        }
        bytes
    };
    let mut reset = Vec::new();
    reset_record(ResetCode::Aborted, &mut reset);
    let seeds = vec![
        (
            "encoder-flow-genesis",
            program(
                &genesis
                    .iter()
                    .map(|record| (0, record.clone()))
                    .collect::<Vec<_>>(),
            ),
        ),
        (
            "encoder-flow-resume",
            program(&[
                (2, vec![0, 64]),
                (4, Vec::new()),
                (1, vec![0, 0, 0, 0, 0]),
                (2, vec![0, 0]),
                (0, genesis[0].clone()),
                (3, Vec::new()),
                (0, reset),
            ]),
        ),
    ];
    seeds::persist(&seeds);
    struct End {
        flow: Flow,
        segment: SegmentId,
        last: u64,
        pending: Vec<u64>,
        confirmed: u64,
        granted: u64,
        window: u64,
        finished: Option<FlowState>,
        reset: bool,
    }
    impl End {
        fn drain(&mut self) {
            // A CREDIT can leave only from here, naming what is confirmed now.
            self.granted = self.granted.max(self.confirmed + self.window);
            let mut record = Vec::new();
            while self.flow.next_plaintext(&mut record) {}
        }
    }
    let check = |bytes: &[u8]| {
        let mut ops = Vec::new();
        let mut rest = bytes;
        while let Some((&op, tail)) = rest.split_first() {
            let Some((length, tail)) = tail.split_first_chunk::<2>() else {
                break;
            };
            let length = usize::from(u16::from_be_bytes(*length)).min(tail.len());
            let (payload, tail) = tail.split_at(length);
            ops.push((op, payload));
            rest = tail;
        }
        let first = SegmentId {
            session: 0,
            number: 1,
        };
        let mut daemon = End {
            flow: Flow::accept(),
            segment: first,
            last: 0,
            pending: Vec::new(),
            confirmed: 0,
            granted: INITIAL_WINDOW,
            window: INITIAL_WINDOW,
            finished: None,
            reset: false,
        };
        daemon
            .flow
            .begin_segment(first, 0)
            .expect("the genesis segment");
        for record in &genesis {
            daemon
                .flow
                .receive(first, record, &mut |delivery| match delivery {
                    Delivery::Open { end, .. }
                    | Delivery::Data { end, .. }
                    | Delivery::End { end } => daemon.last = end,
                    Delivery::Reset(_) => {}
                })
                .expect("a genesis the encoder wrote");
        }
        let mut client = End {
            flow: Flow::open(local.clone()),
            segment: SegmentId {
                session: 0,
                number: 0,
            },
            last: 0,
            pending: Vec::new(),
            confirmed: 0,
            granted: INITIAL_WINDOW,
            window: INITIAL_WINDOW,
            finished: None,
            reset: false,
        };
        client.flow.start_segment();
        for end in [&mut daemon, &mut client] {
            end.flow.delivered(end.last);
            end.confirmed = end.last;
            end.pending.clear();
            for (op, payload) in &ops {
                if let Some(ready) = TunnelReady::parse(payload) {
                    assert_eq!(ready.encode(), *payload, "one spelling");
                }
                if let Some(set) = FlowSet::parse(payload) {
                    assert_eq!(set.encode(), *payload, "one spelling");
                }
                match op % 6 {
                    0 => {
                        let End {
                            flow,
                            segment,
                            last,
                            pending,
                            granted,
                            reset,
                            ..
                        } = &mut *end;
                        let received = flow.receive(*segment, payload, &mut |delivery| {
                            assert!(!*reset, "a reset flow delivers nothing");
                            let (start, finish) = match delivery {
                                Delivery::Open { end, .. } => (0, end),
                                Delivery::Data { bytes, end } => {
                                    assert!(!bytes.is_empty());
                                    (end - (ITEM_HEADER_BYTES + bytes.len()) as u64, end)
                                }
                                Delivery::End { end } => (end - ITEM_HEADER_BYTES as u64, end),
                                Delivery::Reset(_) => {
                                    *reset = true;
                                    return;
                                }
                            };
                            assert_eq!(start, *last, "items are contiguous");
                            assert!(finish <= *granted, "an item past the granted window");
                            *last = finish;
                            pending.push(finish);
                        });
                        if received.is_err() {
                            end.flow.reset(ResetCode::Violation);
                        }
                        // A reset of a flow whose ENDs were exchanged changes nothing.
                        end.reset = end.flow.is_reset();
                    }
                    1 => {
                        let (step, offset) = payload.split_first().unwrap_or((&1, &[]));
                        let offset = offset
                            .first_chunk::<4>()
                            .map_or(0, |offset| u64::from(u32::from_be_bytes(*offset)));
                        // Step 0 is a new session, whose numbers start again.
                        let next = match step {
                            0 => SegmentId {
                                session: end.segment.session + 1,
                                number: 1,
                            },
                            step => SegmentId {
                                session: end.segment.session,
                                number: end.segment.number + u64::from(*step),
                            },
                        };
                        if end.flow.begin_segment(next, offset).is_ok() {
                            end.segment = next;
                        }
                    }
                    2 => {
                        let count = payload
                            .first_chunk::<2>()
                            .map_or(0, |count| usize::from(u16::from_be_bytes(*count)));
                        // A push of nothing ends this end's direction.
                        if count == 0 {
                            end.flow.push_end();
                        } else {
                            end.flow.push_data(&vec![1; count]);
                        }
                        end.drain();
                    }
                    3 => {
                        if !end.pending.is_empty() {
                            let confirmed = end.pending.remove(0);
                            end.flow.delivered(confirmed);
                            end.confirmed = end.confirmed.max(confirmed);
                        }
                    }
                    4 => {
                        end.flow.start_segment();
                        end.drain();
                    }
                    _ => {
                        let window = payload
                            .first_chunk::<4>()
                            .map_or(0, |window| u32::from_be_bytes(*window));
                        end.flow.set_window(window);
                        end.window = u64::from(window.max(WINDOW_FLOOR));
                    }
                }
                let state = end.flow.state();
                if let Some(finished) = end.finished {
                    assert_eq!(state, finished, "a finished flow stays finished");
                } else if state != FlowState::Open {
                    end.finished = Some(state);
                }
            }
        }
    };
    for (_, seed) in &seeds {
        check(seed);
    }
    bolero::check!().with_max_len(32_768).for_each(check);
}

// Bounded proofs: the random engine runs each closure in `cargo test`, and Kani
// proves the ones `targets.json` lists for every input up to the stated length.
// Each keeps one property, so a counterexample names the property it broke.

/// The 24-bit header declares the whole frame: an accepted frame re-encodes to
/// itself, and no strict prefix of it is a frame.
#[test]
#[cfg_attr(kani, kani::proof)]
#[cfg_attr(kani, kani::unwind(26))]
fn proof_proto_frame() {
    bounded::<24>(|bytes: &[u8]| {
        if let Some((kind, body)) = decode_proto_frame(bytes) {
            #[cfg(kani)]
            kani::cover!(!body.is_empty(), "a frame with a body decodes");
            assert_eq!(body.len() + PROTO_HEADER_BYTES, bytes.len());
            assert_eq!(encode_proto_frame(kind, body), bytes);
            assert!(decode_proto_frame(&bytes[..bytes.len() - 1]).is_none());
        }
    });
}

/// A data handshake has exactly one spelling.
#[test]
#[cfg_attr(kani, kani::proof)]
#[cfg_attr(kani, kani::unwind(22))]
fn proof_data_handshake() {
    bounded::<20>(|bytes: &[u8]| {
        if let Some((kind, nonce)) = decode_data_handshake_frame(bytes) {
            #[cfg(kani)]
            kani::cover!(kind == DataHandshakeKind::Ack, "an ack decodes");
            assert_eq!(encode_data_handshake_frame(kind, &nonce), bytes);
        }
    });
}

/// An accepted input run holds exactly `count` valid records, nothing after
/// them, and re-encodes to its own bytes. Random engine only: Kani reached no
/// verdict at 24 or 13 bytes, its records' UTF-8 validation stubbed or not.
#[test]
fn proof_input_run() {
    bounded::<24>(|bytes: &[u8]| {
        if let Some((header, entries)) = parse_input_run(bytes) {
            let entries: Vec<_> = entries
                .map(|entry| {
                    assert!(input_record::decode(entry.payload).is_some());
                    (entry.payload, entry.shadow_modelled)
                })
                .collect();
            assert_eq!(entries.len(), usize::from(header.count));
            let encoded = encode_probed_input_run(
                header.base_seq,
                header.retransmit,
                header.probe,
                header.geometry,
                &entries,
            );
            assert_eq!(&encoded[PROTO_HEADER_BYTES..], bytes);
        }
    });
}

/// The one spelling of `record`: what `build` writes for it, which is what the
/// browser's `encodeKeyRecordInto` writes too.
fn canonical_input_record(record: input_record::InputRecord<'_>) -> Vec<u8> {
    use input_record::{
        InputRecord, KeyEvent, KeyText, MouseAction, MouseButton, WheelDirection, build,
    };
    match record {
        InputRecord::Key(key) => {
            let mut implied = [0; 4];
            let produced = match key.text {
                KeyText::None => None,
                KeyText::Implied(c) => Some(&*c.encode_utf8(&mut implied)),
                KeyText::Explicit(text) => Some(text),
            };
            let event = match key.event {
                KeyEvent::Press => 0,
                KeyEvent::Repeat => 1,
                KeyEvent::Release => 2,
            };
            let spec = build::Key {
                event,
                key: key.key,
                mods: key.mods,
                shifted: key.shifted,
                base: key.base,
                text: None,
            };
            build::key_typing(spec, produced)
        }
        InputRecord::Text(text) => build::text(text),
        InputRecord::Paste(text) => build::paste(text),
        InputRecord::Mouse(mouse) => {
            let action = match mouse.action {
                MouseAction::Press => 0,
                MouseAction::Release => 1,
                MouseAction::Motion => 2,
            };
            let button = match mouse.button {
                MouseButton::Left => 0,
                MouseButton::Middle => 1,
                MouseButton::Right => 2,
                MouseButton::None => 3,
            };
            build::mouse(action, button, mouse.mods, mouse.column, mouse.row)
        }
        InputRecord::Wheel(wheel) => {
            let direction = match wheel.direction {
                WheelDirection::Up => 0,
                WheelDirection::Down => 1,
                WheelDirection::Left => 2,
                WheelDirection::Right => 3,
            };
            build::wheel(direction, wheel.mods, wheel.count, wheel.column, wheel.row)
        }
        InputRecord::Focus(focused) => build::focus(focused),
    }
}

/// Every accepted input record is the one spelling its encoders write, so no
/// two byte strings carry the same input.
fn assert_canonical(bytes: &[u8]) {
    if let Some(record) = input_record::decode(bytes) {
        assert_eq!(canonical_input_record(record), bytes, "{record:?}");
    }
}

/// Random records up to twelve bytes. Kani reached no verdict on this property
/// even at four bytes, the decoder and both encoders together, so it is not in
/// the Kani list; the enumeration below settles the shortest records.
#[test]
fn proof_input_record_canonical() {
    bounded::<12>(assert_canonical);
}

/// Every byte string of at most three bytes, which holds a key with its
/// extension byte: a proof by enumeration.
#[test]
fn proof_input_records_up_to_three_bytes() {
    let mut bytes = Vec::with_capacity(3);
    for len in 0..=3u32 {
        for value in 0..1u32 << (8 * len) {
            bytes.clear();
            bytes.extend_from_slice(&value.to_le_bytes()[..len as usize]);
            assert_canonical(&bytes);
        }
    }
}
