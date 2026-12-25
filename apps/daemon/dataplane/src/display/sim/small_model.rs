//! Both ends of the compact form, the short record and the real record layer
//! through a hostile link: loss, reordering past every window, duplication,
//! acknowledgements lost and late, datagrams rebuilt by parity, new display
//! generations, resyncs and new Noise sessions. Whatever opens and resolves
//! must be the frame that was sent, byte for byte.

use crate::display::short_record::{Restorer, counter_of, fits, shorten};
use merkur_codec::small::{Check, KEEP, REACH, SmallError, SmallReceiver, SmallSender, is_compact};
use merkur_codec::wire::{STAGED_BODY_OFFSET, parse_wire, stage_wire_frame, wire_header};
use merkur_codec::{CellAttrs, CellRepr, FrameHeader, FrameKind, StreamHeader, write_stream_header};

struct Rng(u64);

impl Rng {
    fn below(&mut self, n: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 11) % n
    }

    fn one_in(&mut self, n: u64) -> bool {
        self.below(n) == 0
    }
}

fn transports(tag: u8) -> (crate::e2e::NoiseTransport, crate::e2e::NoiseTransport) {
    use crate::e2e::{NoiseHandshake, derive_prologue, generate_static_keypair};
    let prologue = derive_prologue("small-model", "daemon", &[tag; 64]);
    let (browser, daemon) = (generate_static_keypair().unwrap().0, generate_static_keypair().unwrap().0);
    let mut initiator = NoiseHandshake::new_initiator(&browser, &[7; 32], &prologue).unwrap();
    let mut responder = NoiseHandshake::new_responder(&daemon, &[7; 32], &prologue).unwrap();
    responder.read_message(&initiator.write_message(b"").unwrap()).unwrap();
    initiator.read_message(&responder.write_message(b"").unwrap()).unwrap();
    responder.read_message(&initiator.write_message(b"").unwrap()).unwrap();
    (responder.into_transport().unwrap(), initiator.into_transport().unwrap())
}

const LANE: usize = 2;
const CHANNEL: u8 = 3;

struct Flight {
    due: u64,
    session: u32,
    wire: Vec<u8>,
    staged: Vec<u8>,
    check: Option<Check>,
    generation: u32,
    seq: u32,
    rebuilt: bool,
}

#[derive(Default, Debug)]
struct Tally {
    sent: u64,
    compact: u64,
    decoded: u64,
    unresolved: u64,
    refused_records: u64,
    sessions: u32,
    generations: u32,
}

/// A staged frame like the send path's: a header that drifts from the last
/// one, and sometimes rows.
fn next_frame(rng: &mut Rng, header: &mut FrameHeader, stream: &mut StreamHeader, input: &str) -> Vec<u8> {
    let (cols, rows) = (header.cols, header.rows);
    header.frame_id = stream.seq;
    header.presentation_id = stream.seq.wrapping_sub(rng.below(3) as u32 * u32::from(rng.one_in(6)));
    header.row_predecessor_presentation_id = if rng.one_in(5) { 0 } else { header.presentation_id.wrapping_sub(1 + rng.below(4) as u32) };
    header.presentation_member_count = u16::from(rng.one_in(3));
    header.presentation_member_index = 0;
    header.presentation_coherent = rng.one_in(2);
    header.presentation_end = rng.one_in(2);
    header.closure_digest = if rng.one_in(15) { rng.below(u64::MAX).max(1) } else { 0 };
    header.demand_serial = header.demand_serial.wrapping_add(u32::from(rng.one_in(3)));
    header.scroll_serial = header.scroll_serial.wrapping_add(rng.below(40) as u32 * u32::from(rng.one_in(9)));
    if rng.one_in(30) {
        header.mode_flags = rng.below(512) as u16;
        header.cursor_shape = rng.below(5) as u8;
        header.cursor_visible = rng.below(2) as u8;
    }
    if rng.one_in(8) {
        header.cursor_row = rng.below(rows.into()) as u16;
        header.cursor_col = rng.below(cols.into()) as u16;
    }
    let mut entries: Vec<(u16, u16, Vec<CellRepr>)> = Vec::new();
    let typed: Vec<char> = input.chars().collect();
    if !rng.one_in(3) {
        for _ in 0..1 + rng.below(3) * u64::from(rng.one_in(4)) {
            let style = CellRepr {
                fg: if rng.one_in(3) { [rng.below(256) as u8, 7, 9] } else { merkur_codec::DEFAULT_FOREGROUND },
                bg: merkur_codec::DEFAULT_BACKGROUND,
                attrs: if rng.one_in(5) { CellAttrs::BOLD } else { CellAttrs::NONE },
                ..CellRepr::BLANK
            };
            let count = if rng.one_in(9) { cols } else { (1 + rng.below(6) as u16).min(cols) };
            let typing = rng.one_in(2) && header.cursor_col >= count && typed.len() >= usize::from(count);
            let (row, left) = if typing { (header.cursor_row, header.cursor_col - count) } else { (rng.below(rows.into()) as u16, rng.below(u64::from(cols - count) + 1) as u16) };
            if entries.iter().any(|(held, ..)| *held == row) {
                continue;
            }
            let cells = (0..usize::from(count))
                .map(|at| CellRepr {
                    codepoint: if typing { u32::from(typed[typed.len() - usize::from(count) + at]) } else { [0x20, 0x61, 0x430, 0x2801, 0x1f600, 0x2500][rng.below(6) as usize] + rng.below(20) as u32 },
                    ..style
                })
                .collect();
            entries.push((row, left, cells));
        }
    }
    header.row_count = entries.len() as u16;
    let mut frame = Vec::new();
    let rows = entries.iter().map(|(row, left, cells)| merkur_codec::RowRef { row_index: *row, left: *left, cells, graphics: &[] });
    merkur_codec::encode_frame_into(&mut frame, header, rows);
    stream.flags = 0;
    stream.msg_type = merkur_codec::MSG_TYPE_DISPLAY_PATCH;
    stream.body_len = (frame.len() - merkur_codec::STREAM_HEADER_BYTES) as u32;
    write_stream_header(&mut frame, stream);
    frame
}

#[expect(clippy::too_many_lines, reason = "one schedule, start to finish")]
fn run(seed: u64, steps: u64, loss: u64, dup: u64, late: u64) -> Tally {
    let mut rng = Rng(seed | 1);
    let mut tally = Tally::default();
    let (mut daemon, mut browser) = transports(0);
    let (mut sender, mut receiver, mut restorer) = (SmallSender::default(), SmallReceiver::default(), Restorer::default());
    let mut header = merkur_codec::parse_frame_header(&{
        let mut frame = Vec::new();
        let blank = FrameHeader {
            kind: FrameKind::Delta, memory_only: false, cols: 80, rows: 24, cursor_col: 4, cursor_row: 3, cursor_shape: 0, cursor_visible: 1, mode_flags: 0,
            row_count: 0, frame_id: 1, presentation_id: 1, presentation_member_index: 0, presentation_member_count: 0, row_predecessor_presentation_id: 0,
            presentation_coherent: false, presentation_end: false, chunk_index: 0, chunk_count: 1, demand_serial: 0, demand_limited: false, demand_prompt: false,
            demand_awaits_grant: false, closure_digest: 0, scroll_serial: 0, echo_horizon: 0,
        };
        merkur_codec::encode_frame_into(&mut frame, &blank, std::iter::empty());
        write_stream_header(&mut frame, &StreamHeader { msg_type: merkur_codec::MSG_TYPE_DISPLAY_PATCH, flags: 0, body_len: 55, seq: 1, generation: 1, input_seq: 0 });
        frame
    }).unwrap();
    let mut stream = StreamHeader { msg_type: merkur_codec::MSG_TYPE_DISPLAY_PATCH, flags: 0, body_len: 0, seq: 0, generation: 1, input_seq: 0 };
    let (mut session, mut next_counter) = (0u32, 0u64);
    let mut flight: Vec<Flight> = Vec::new();
    let mut acks: Vec<(u64, u32, u32, u32, bool)> = Vec::new();
    let mut typed = String::new();
    let mut newest_opened = None::<u64>;
    let mut ack_blackout = 0u64;
    for step in 0..steps {
        // A keystroke: the browser holds it before the daemon can answer it.
        if rng.one_in(2) {
            stream.input_seq += 1;
            let c = ['a', 'Z', ' ', 'ж', '7', '\u{7f}', '\r'][rng.below(7) as usize];
            typed.push(c);
            let bytes = c.to_string();
            sender.input.push(stream.input_seq, bytes.as_bytes());
            receiver.input.push(stream.input_seq, bytes.as_bytes());
            header.cursor_col = (header.cursor_col + 1) % header.cols;
            header.echo_horizon = stream.input_seq - u32::from(rng.one_in(4));
        }
        // A new generation: a resize or a resync. Its sequences start over.
        if rng.one_in(400) {
            stream.generation += 1;
            stream.seq = 0;
            tally.generations += 1;
            if rng.one_in(2) {
                (header.cols, header.rows) = (40 + rng.below(200) as u16, 10 + rng.below(80) as u16);
                header.cursor_col = 0;
                header.cursor_row = 0;
            }
        }
        // A rebind: fresh keys, counters from zero. Late datagrams of the old
        // session cannot open.
        if rng.one_in(1500) {
            session += 1;
            tally.sessions += 1;
            (daemon, browser) = transports(session as u8);
            receiver.begin_session();
            restorer.begin_session();
            newest_opened = None;
        }
        // Acknowledgements stall: often briefly, sometimes past the short
        // counter's reach.
        if rng.one_in(900) {
            ack_blackout = step + rng.below(300);
        }
        if rng.one_in(9000) {
            ack_blackout = step + 4000;
        }
        stream.seq += 1;
        let staged = next_frame(&mut rng, &mut header, &mut stream, &typed);
        let check = rng.one_in(7).then(|| Check { rows: [rng.below(u64::MAX) & ((1u64 << header.rows.min(63)) - 1), 0, 0, 0], digest: rng.below(u64::MAX) });
        let mut plain = Vec::new();
        let mut coded = sender.encode(next_counter, &staged, None, check.as_ref(), &mut plain).is_some();
        let full = {
            let mut head = [0u8; merkur_codec::wire::MAX_WIRE_HEADER_BYTES];
            let len = wire_header(&staged, &mut head).unwrap();
            [&head[..len], &staged[STAGED_BODY_OFFSET..]].concat()
        };
        assert!(!is_compact(&full));
        let mut seal = |plain: &[u8]| [&[CHANNEL][..], &daemon.seal_datagram(LANE, plain).unwrap()].concat();
        let mut wire = seal(if coded { &plain } else { &full });
        // The sender learns of a new session as production does: the counter
        // it got is not the one it coded for.
        if counter_of(&wire) != Some(next_counter) {
            sender.begin_session(0);
            if coded {
                coded = false;
                wire = seal(&full);
            }
        }
        let counter = counter_of(&wire).unwrap();
        next_counter = counter + 1;
        if !coded {
            sender.sent_plain(counter, &staged);
        }
        assert!(!coded || is_compact(&plain));
        tally.sent += 1;
        tally.compact += u64::from(coded);
        if fits(counter, sender.opened) {
            let from = shorten(&mut wire).unwrap();
            wire.drain(..from);
        }
        let base = Flight { due: 0, session, wire, staged, check: check.filter(|_| coded), generation: stream.generation, seq: stream.seq, rebuilt: !coded && rng.one_in(10) };
        let delays = [rng.below(4), rng.below(100) * u64::from(rng.one_in(10)), rng.below(3000) * u64::from(rng.below(1000) < late)];
        let due = step + delays.iter().sum::<u64>();
        if rng.below(100) < dup {
            flight.push(Flight { due: due + rng.below(50), wire: base.wire.clone(), staged: base.staged.clone(), rebuilt: false, ..base });
        }
        if rng.below(100) >= loss {
            flight.push(Flight { due, ..base });
        }
        let (now, later): (Vec<_>, Vec<_>) = flight.into_iter().partition(|f| f.due <= step);
        flight = later;
        for f in now {
            if f.rebuilt {
                // Parity rebuilt it: it has no counter, so it is no state, and
                // its acknowledgement says so.
                acks.push((step + rng.below(200), f.session, f.generation, f.seq, false));
                continue;
            }
            let mut record = Vec::new();
            let counter = restorer.restore(&f.wire, &mut record).unwrap();
            let opened = if record[0] == CHANNEL { browser.open_datagram(LANE, &record[1..]).ok() } else { None };
            let Some(plain) = opened else {
                tally.refused_records += 1;
                continue;
            };
            assert_eq!(f.session, session, "a record of another session opened");
            restorer.opened(counter);
            newest_opened = Some(newest_opened.map_or(counter, |n| n.max(counter)));
            let staged = if is_compact(&plain) {
                let mut staged = Vec::new();
                match receiver.decode(counter, &plain, &mut staged) {
                    Ok(check) => assert_eq!(check, f.check, "a check changed on the way"),
                    Err(SmallError::Unresolved) => {
                        // Prediction also reads the input kept behind it: a frame
                        // late by that many keys is refused too.
                        let predicts = merkur_codec::small::arms() & merkur_codec::small::ARM_ECHO != 0;
                        assert!(predicts || newest_opened.unwrap() - counter >= KEEP - REACH, "a state in reach was not held: {counter} {newest_opened:?}");
                        tally.unresolved += 1;
                        continue;
                    }
                    Err(SmallError::Corrupt) => panic!("an authentic frame read as corrupt"),
                }
                staged
            } else {
                let parsed = parse_wire(&plain).unwrap();
                receiver.received_plain(counter, &parsed);
                let mut staged = Vec::new();
                stage_wire_frame(&parsed, &plain[parsed.body_offset..], &mut staged);
                staged
            };
            assert_eq!(staged, f.staged, "a frame decoded as another: seed {seed} step {step}");
            tally.decoded += 1;
            if step >= ack_blackout && !rng.one_in(5) {
                acks.push((step + rng.below(60) + rng.below(400) * u64::from(rng.one_in(20)), f.session, f.generation, f.seq, true));
            }
        }
        acks.retain(|&(due, of, generation, seq, received)| {
            if due > step {
                return true;
            }
            // The browser's window spans sessions, so an ACK of the new one may
            // still name datagrams of the old: they must name no state.
            let _ = of;
            if received {
                sender.acknowledged(generation, seq);
            }
            false
        });
    }
    tally
}

#[test]
fn both_ends_agree_whatever_the_link_does() {
    let mut whole = Tally::default();
    for (index, (loss, dup, late)) in [(0, 0, 0), (1, 1, 5), (5, 5, 20), (20, 10, 50), (50, 30, 200), (0, 100, 0), (10, 0, 900)].into_iter().enumerate() {
        for seed in 0..6u64 {
            let t = run(0x9e37_79b9_7f4a_7c15u64.wrapping_mul(seed * 31 + index as u64 + 1), 12_000, loss, dup, late);
            assert!(t.compact * 10 > t.sent * 4, "loss {loss}: the compact form hardly ran: {t:?}");
            whole.sent += t.sent;
            whole.compact += t.compact;
            whole.decoded += t.decoded;
            whole.unresolved += t.unresolved;
            whole.refused_records += t.refused_records;
            whole.sessions += t.sessions;
            whole.generations += t.generations;
        }
    }
    println!("{whole:?}");
    assert!(whole.unresolved > 0 && whole.sessions > 50 && whole.generations > 500, "{whole:?}");
}

/// Any bytes at all decode to an error or a frame, never a panic or a hang.
#[test]
fn arbitrary_payloads_never_panic() {
    let mut rng = Rng(77);
    let (mut sender, mut receiver) = (SmallSender::default(), SmallReceiver::default());
    let mut stream = StreamHeader { msg_type: merkur_codec::MSG_TYPE_DISPLAY_PATCH, flags: 0, body_len: 0, seq: 0, generation: 1, input_seq: 0 };
    let mut header = None::<FrameHeader>;
    let mut good = 0;
    for counter in 0..30_000u64 {
        stream.seq += 1;
        let mut h = header.unwrap_or(FrameHeader {
            kind: FrameKind::Delta, memory_only: false, cols: 80, rows: 24, cursor_col: 4, cursor_row: 3, cursor_shape: 0, cursor_visible: 1, mode_flags: 0,
            row_count: 0, frame_id: 1, presentation_id: 1, presentation_member_index: 0, presentation_member_count: 0, row_predecessor_presentation_id: 0,
            presentation_coherent: false, presentation_end: false, chunk_index: 0, chunk_count: 1, demand_serial: 0, demand_limited: false, demand_prompt: false,
            demand_awaits_grant: false, closure_digest: 0, scroll_serial: 0, echo_horizon: 0,
        });
        let staged = next_frame(&mut rng, &mut h, &mut stream, "abc");
        header = Some(h);
        let mut plain = Vec::new();
        let mut out = Vec::new();
        if sender.encode(counter, &staged, None, None, &mut plain).is_none() {
            sender.sent_plain(counter, &staged);
            let mut head = [0u8; merkur_codec::wire::MAX_WIRE_HEADER_BYTES];
            let len = wire_header(&staged, &mut head).unwrap();
            let whole = [&head[..len], &staged[STAGED_BODY_OFFSET..]].concat();
            receiver.received_plain(counter, &parse_wire(&whole).unwrap());
        } else {
            for _ in 0..3 {
                let mut bad = plain.clone();
                for _ in 0..1 + rng.below(3) {
                    let at = rng.below(bad.len() as u64) as usize;
                    bad[at] ^= 1 << rng.below(8);
                }
                bad.truncate(1 + rng.below(bad.len() as u64 + 3) as usize);
                good += u32::from(receiver.probe(counter, &bad, &mut out).is_ok());
            }
            receiver.decode(counter, &plain, &mut out).unwrap();
            assert_eq!(out, staged);
        }
        sender.acknowledged(1, stream.seq);
    }
    println!("{good} damaged payloads still read as some frame; the record tag refuses them first");
}
