#![expect(
    clippy::cast_possible_truncation,
    reason = "a test's own small counts, and bytes drawn from a random word"
)]

use super::*;
use crate::wire::parse_wire;

/// A small deterministic generator, so a failure names its seed.
pub(super) struct Rng(pub(super) u64);

impl Rng {
    pub(super) fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }

    pub(super) fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }

    pub(super) fn chance(&mut self, percent: u64) -> bool {
        self.below(100) < percent
    }
}

/// The next frame of a session: mostly small moves from the last, sometimes anything at all.
pub(super) fn next_frame(
    rng: &mut Rng,
    stream: &mut StreamHeader,
    header: &mut FrameHeader,
) -> Vec<u8> {
    let wild = rng.chance(8);
    let mut any = |near: u32, spread: u64| {
        if wild {
            rng.next() as u32
        } else {
            near.wrapping_add(rng.below(spread) as u32)
        }
    };
    stream.seq = any(stream.seq.wrapping_add(1), 1).max(1);
    stream.input_seq = any(stream.input_seq, 3);
    header.scroll_serial = any(header.scroll_serial, 2);
    header.demand_serial = any(header.demand_serial, 2);
    header.presentation_id = stream.seq.wrapping_sub(any(0, 2));
    header.row_predecessor_presentation_id = any(header.presentation_id.wrapping_sub(3), 5);
    header.echo_horizon = any(stream.input_seq, 1);
    header.frame_id = stream.seq;
    if rng.chance(5) {
        (header.cols, header.rows) = (rng.below(1024) as u16, rng.below(512) as u16);
        header.mode_flags = rng.below(512) as u16;
        header.cursor_shape = rng.below(16) as u8;
    }
    if rng.chance(10) {
        header.row_predecessor_presentation_id = 0;
        header.echo_horizon = 0;
    }
    header.cursor_col = if rng.chance(20) {
        rng.below(1024) as u16
    } else {
        (header.cursor_col + 1) & 1023
    };
    header.cursor_row = if rng.chance(10) {
        rng.below(512) as u16
    } else {
        header.cursor_row
    };
    header.presentation_coherent = rng.chance(50);
    header.presentation_end = rng.chance(80);
    header.demand_limited = rng.chance(10);
    header.demand_prompt = rng.chance(10);
    header.demand_awaits_grant = rng.chance(5);
    header.memory_only = rng.chance(5);
    header.kind = if rng.chance(3) {
        FrameKind::Snapshot
    } else {
        FrameKind::Delta
    };
    header.presentation_member_index = rng.below(3) as u16;
    header.presentation_member_count = rng.below(4) as u16;
    header.closure_digest = if rng.chance(5) { rng.next() | 1 } else { 0 };
    (header.chunk_index, header.chunk_count) = if rng.chance(3) { (1, 5) } else { (0, 1) };
    stream.flags = u8::from(rng.chance(20)) << 1;
    let mut body = Vec::new();
    match rng.below(6) {
        0 | 1 => header.row_count = 0,
        2 => {
            header.row_count = 1;
            body.extend((0..rng.below(CODED_BODY_BYTES as u64 + 1)).map(|_| rng.next() as u8));
        }
        3 => {
            header.row_count = rng.below(300) as u16;
            body.extend((0..rng.below(600)).map(|_| rng.next() as u8));
        }
        pick => {
            stream.flags |= DISPLAY_HEADER_FLAG_COMPRESSED_MZ;
            header.row_count = 1 + rng.below(4) as u16;
            let rest: Vec<u8> = (0..if pick == 4 { 0 } else { rng.below(40) })
                .map(|_| rng.next() as u8)
                .collect();
            // A possible echo's stream has up to seven zeros after it.
            let flags = [0, 1, 4, 5, 8, 9][rng.below(6) as usize];
            let zeros = if flags & MzHead::TYPED != 0 {
                rng.below(8) as u8
            } else {
                0
            };
            MzHead {
                flags: flags | zeros << 4,
                own: rng
                    .chance(80)
                    .then(|| stream.seq.wrapping_sub(rng.below(300) as u32)),
                rest: &rest,
            }
            .write(&mut body);
            if rng.chance(20) {
                // All of a short stream is in its state.
                body.extend_from_slice(&(rng.below(RANS_L.into()) as u32).to_be_bytes());
            } else {
                let state = RANS_L + rng.below(u64::from(RANS_L) * 255) as u32;
                body.extend_from_slice(&state.to_be_bytes());
                body.extend((0..rng.below(60)).map(|_| rng.next() as u8));
            }
            body.extend(std::iter::repeat_n(0, zeros.into()));
        }
    }
    let mut out = [0u8; MAX_WIRE_HEADER_BYTES];
    let len = wire::encode_wire_header(stream, header, &mut out).unwrap();
    let mut message = out[..len].to_vec();
    message.extend_from_slice(&body);
    message
}

pub(super) fn start() -> (StreamHeader, FrameHeader) {
    let mut header = Head::START.header;
    (header.cols, header.rows) = (120, 40);
    (Head::START.stream, header)
}

#[test]
fn every_frame_comes_back_byte_for_byte() {
    let steps = if cfg!(miri) { 300 } else { 60_000 };
    let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
    let (mut stream, mut header) = start();
    let (mut sender, mut receiver) = (LinkSender::default(), LinkReceiver::default());
    let (mut compact, mut out) = (Vec::new(), Vec::new());
    let (mut small, mut holds, mut uplink) = (0, 0, 0);
    for counter in 0..steps {
        let message = next_frame(&mut rng, &mut stream, &mut header);
        let check = rng.chance(20).then(|| {
            let mut rows = RowSet::default();
            let grid = usize::from(header.rows).min(256);
            for row in (0..grid).filter(|_| !rng.chance(5)) {
                rows.insert(row);
            }
            ScreenCheck {
                rows,
                hash: rng.next(),
            }
        });
        uplink += rng.below(4);
        let held_ms = rng.below(20) as u32;
        let input = rng.chance(80).then_some((stream.input_seq, held_ms));
        if sender.compact(
            counter,
            &message,
            &Beside {
                check,
                uplink,
                input,
            },
            &mut compact,
        ) {
            small += 1;
            let got = receiver
                .expand(counter, &compact, &mut out)
                .expect("a compact frame expands");
            assert_eq!(out, message, "counter {counter}");
            assert_eq!(got.check, check, "counter {counter}");
            let told = got.hold_ms.map(u32::from);
            assert!(
                told.is_none_or(|held| input.is_some() && held == held_ms),
                "counter {counter}"
            );
            holds += usize::from(got.hold_ms.is_some());
            // The browser is told late, and never of a datagram the daemon did not open.
            assert!(
                got.uplink <= uplink && uplink - got.uplink < up::RESTATE,
                "counter {counter}"
            );
        } else {
            sender.note_full(counter, &message);
            receiver.note_full(counter, &message);
        }
        let read = parse_wire(&message).unwrap();
        if rng.chance(70) {
            sender.note_acknowledged(read.stream.generation, read.stream.seq);
        }
    }
    // Fields that change at random cost more than the model's real traffic does, and a frame no
    // smaller this way goes whole. Most must not, or this proves nothing.
    assert!(small > steps * 3 / 4, "{small} of {steps} were compact");
    assert!(
        holds as u64 > steps / 8,
        "{holds} of {steps} said how long the input was held"
    );
}

/// The body of one row entry: `cells` cells of row 4 from column 20.
fn row_at_20(cells: u8, entries: &[u8]) -> Vec<u8> {
    // The length counts the colour mode in front of the entries.
    [
        &[0, 4, 0, 20, 0, cells, 0, 1 + entries.len() as u8, 0],
        entries,
    ]
    .concat()
}

/// Which characters rows show does not show in the length, one or several of them, plain or in a
/// style of their own, with a screen check beside them or without, at any place in a session.
#[test]
fn a_length_does_not_tell_which_characters() {
    let mut rng = Rng(77);
    let ascii: Vec<u32> = (0x20..0x7f).collect();
    let cyrillic: Vec<u32> = (0x400..0x480).collect();
    for letters in [ascii, cyrillic] {
        for (cells, styled, checked) in [
            (1, false, false),
            (1, false, true),
            (1, true, false),
            (3, false, false),
            (5, true, true),
        ] {
            for _ in 0..if cfg!(miri) { 1 } else { 40 } {
                let (mut stream, mut header) = start();
                (stream.seq, stream.input_seq) =
                    (1 + rng.below(50) as u32, rng.below(1 << 20) as u32);
                (header.row_count, header.cursor_row, header.cursor_col) = (1, 4, 20 + cells);
                let mut rows = RowSet::default();
                (0..40).for_each(|row| rows.insert(row));
                let check = checked.then(|| ScreenCheck {
                    rows,
                    hash: rng.next(),
                });
                let mut lengths = std::collections::BTreeSet::new();
                for turn in 0..if cfg!(miri) { 3 } else { 200 } {
                    let mut entries = Vec::new();
                    for _ in 0..cells {
                        let letter = letters[if cells == 1 {
                            turn % letters.len()
                        } else {
                            rng.below(letters.len() as u64) as usize
                        }];
                        entries.push(if styled { crate::cell::HAS_FG } else { 0 });
                        crate::varint::encode_varint_u32(&mut entries, letter);
                        entries.extend(styled.then_some(3));
                    }
                    let body = row_at_20(cells as u8, &entries);
                    let cursor = (header.cursor_row, header.cursor_col);
                    let short = RowsPricer::default().bits(&HeldCells::default(), cursor, 1, &body);
                    assert!(short.is_some(), "the rows have the short form");
                    let mut wire = [0u8; MAX_WIRE_HEADER_BYTES];
                    let len = wire::encode_wire_header(&stream, &header, &mut wire).unwrap();
                    let message = [&wire[..len], &body].concat();
                    let mut compact = Vec::new();
                    let beside = Beside {
                        check,
                        ..Beside::default()
                    };
                    let mut sender = LinkSender::default();
                    assert!(sender.compact(0, &message, &beside, &mut compact));
                    lengths.insert(compact.len());
                }
                assert_eq!(
                    lengths.len(),
                    1,
                    "{cells} cells, styled {styled}, checked {checked}: {lengths:?}"
                );
            }
        }
    }
}

/// A frame that only moves the cursor to the next cell takes what a letter there takes, and one that
/// states the input and shows nothing takes less.
#[test]
fn a_cursor_move_is_as_long_as_a_letter() {
    let frame = |seq: u32, col: u16, letter: Option<u8>| {
        let (mut stream, mut header) = start();
        (stream.seq, stream.input_seq, header.frame_id) = (seq, seq, seq);
        (header.presentation_id, header.echo_horizon) = (seq, seq);
        header.row_predecessor_presentation_id = seq - 1;
        (
            header.presentation_coherent,
            header.presentation_member_count,
        ) = (true, 1);
        (header.cursor_row, header.cursor_col) = (4, col);
        header.row_count = letter.is_some().into();
        let mut wire = [0u8; MAX_WIRE_HEADER_BYTES];
        let len = wire::encode_wire_header(&stream, &header, &mut wire).unwrap();
        let row = letter.map(|letter| row_at_20(1, &[0, letter]));
        [&wire[..len], &row.unwrap_or_default()].concat()
    };
    let told = |col, letter| {
        let (mut sender, mut receiver) = (LinkSender::default(), LinkReceiver::default());
        let (mut compact, mut out) = (Vec::new(), Vec::new());
        for (counter, message) in [
            frame(1, 20, None),
            frame(2, 20, None),
            frame(3, col, letter),
        ]
        .iter()
        .enumerate()
        {
            assert!(sender.compact(counter as u64, message, &Beside::default(), &mut compact));
            receiver.expand(counter as u64, &compact, &mut out).unwrap();
            assert_eq!(&out, message);
            sender.note_acknowledged(
                parse_wire(message).unwrap().stream.generation,
                counter as u32 + 1,
            );
        }
        compact.len()
    };
    assert_eq!(told(21, Some(b'e')), LEAST_BYTES);
    assert_eq!(told(21, None), LEAST_BYTES);
    assert!(told(20, None) < LEAST_BYTES);

    // Sent again before the browser has acknowledged it, it is as long again, and so is a move back
    // and that sent again.
    let mut sender = LinkSender::default();
    let mut compact = Vec::new();
    for (counter, col) in [20, 21, 21, 20, 20].into_iter().enumerate() {
        let message = frame(counter as u32 + 1, col, None);
        assert!(sender.compact(counter as u64, &message, &Beside::default(), &mut compact));
        if counter > 0 {
            assert_eq!(compact.len(), LEAST_BYTES, "datagram {counter}");
        } else {
            sender.note_acknowledged(parse_wire(&message).unwrap().stream.generation, 1);
        }
    }
}

/// Every distance to the predecessor comes back, or the frame goes whole: half the range away has
/// the code that says there is none.
#[test]
fn a_predecessor_at_any_distance_comes_back() {
    for back in [0u32, 1, 8, u32::MAX, (1 << 31) - 1, 1 << 31, (1 << 31) + 1] {
        let (mut stream, mut header) = start();
        stream.seq = 1;
        header.presentation_id = 9;
        header.row_predecessor_presentation_id = 9u32.wrapping_sub(back);
        let mut wire = [0u8; MAX_WIRE_HEADER_BYTES];
        let len = wire::encode_wire_header(&stream, &header, &mut wire).unwrap();
        let (mut compact, mut out) = (Vec::new(), Vec::new());
        let coded =
            LinkSender::default().compact(0, &wire[..len], &Beside::default(), &mut compact);
        assert_eq!(coded, back != 1 << 31, "{back}");
        if coded {
            LinkReceiver::default()
                .expand(0, &compact, &mut out)
                .unwrap();
            assert_eq!(out, wire[..len], "{back}");
        }
    }
}

/// Any bytes at all give a frame or a refusal, never a panic, and never a header the wire
/// format would not write.
#[test]
fn garbage_is_refused_or_canonical() {
    let steps = if cfg!(miri) { 300 } else { 200_000 };
    let mut rng = Rng(7);
    let mut receiver = LinkReceiver::default();
    let mut out = Vec::new();
    for counter in 0..steps {
        let bytes: Vec<u8> = (0..rng.below(40)).map(|_| rng.next() as u8).collect();
        if receiver.expand(counter, &bytes, &mut out).is_ok() {
            parse_wire(&out).expect("an expanded frame is a wire frame");
        }
    }
}

/// A possible echo's rows end in zeros that make them as long as any other's. The two coders share
/// a state, and one that is small enough to take them in must not.
#[test]
fn a_levelled_echo_comes_back_byte_for_byte() {
    use crate::mz::{MzEncoder, MzReceiver, MzSender, Shown};
    let (mut stream, mut header) = start();
    stream.flags |= DISPLAY_HEADER_FLAG_COMPRESSED_MZ;
    header.row_count = 1;
    for cells in 1..=4u8 {
        let mut lens = std::collections::BTreeSet::new();
        for codepoint in (0x20..0x7f)
            .filter(|cp| *cp != u32::from(b'b'))
            .chain([0x3ff, 0x7ff, 0xffff, 0x1f63f, 0x2_03ff])
        {
            let mut entries = vec![0];
            crate::varint::encode_varint_u32(&mut entries, codepoint);
            (1..cells).for_each(|at| entries.extend([0, b'a' + at]));
            let rows = row_at_20(cells, &entries);
            (header.cursor_row, header.cursor_col) = (4, 20 + u16::from(cells));
            let shown = Shown::of(&header, true);
            let mut body = Vec::new();
            MzEncoder::default()
                .encode(&mut MzSender::default(), false, shown, 1, &rows, &mut body)
                .expect("rows");
            let mut out = [0u8; MAX_WIRE_HEADER_BYTES];
            let len = wire::encode_wire_header(&stream, &header, &mut out).unwrap();
            let message = [&out[..len], &body].concat();
            let (mut compact, mut back) = (Vec::new(), Vec::new());
            assert!(LinkSender::default().compact(1, &message, &Beside::default(), &mut compact));
            LinkReceiver::default()
                .expand(1, &compact, &mut back)
                .expect("a compact frame expands");
            assert_eq!(back, message, "{codepoint:#x}, {cells} cells");
            let mut read = Vec::new();
            MzReceiver::default()
                .decode(1, 1, shown, &back[len..], 1, &mut read)
                .expect("a payload");
            assert_eq!(read, rows);
            if codepoint < 128 {
                lens.insert(compact.len());
            }
        }
        assert_eq!(lens.len(), 1, "{cells} cells take {lens:?}");
    }
}
