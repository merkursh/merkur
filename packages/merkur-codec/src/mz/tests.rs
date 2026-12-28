#![expect(
    clippy::cast_possible_truncation,
    clippy::let_underscore_must_use,
    clippy::too_many_lines,
    reason = "a test's own small counts, values drawn from a random word, a result only asked not to \
              panic, and one long session"
)]

use super::*;
use crate::cell::CellRepr;
use std::collections::VecDeque;

/// A small deterministic generator, so a failure names its seed.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d) >> 11
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    fn chance(&mut self, percent: u64) -> bool {
        self.below(100) < percent
    }
}

struct Screen {
    cols: u16,
    rows: u16,
    cells: Vec<CellRepr>,
    shown: Shown,
    draws: Draws,
}

/// What a program draws, beside words.
#[derive(Clone, Copy, PartialEq)]
enum Draws {
    Words,
    /// Cells that each bring a colour near the one before, in one or both grounds.
    Pictures,
    /// Any character in any of sixteen colours.
    Noise,
}

const WORDS: [&str; 8] = [
    "error",
    "src/main.rs",
    "  ",
    "warning:",
    "0x7f",
    "│",
    "界面",
    "done ",
];

impl Screen {
    fn new(cols: u16, rows: u16) -> Self {
        let cells = vec![CellRepr::BLANK; usize::from(cols) * usize::from(rows)];
        let shown = Shown {
            cols,
            rows,
            ..Shown::default()
        };
        Self {
            cols,
            rows,
            cells,
            shown,
            draws: Draws::Words,
        }
    }

    fn write(&mut self, rng: &mut Rng, row: u16) {
        let mut col = if rng.chance(40) {
            0
        } else {
            rng.below(self.cols.into()) as usize
        };
        let start = usize::from(row) * usize::from(self.cols);
        let end = (col + 1 + rng.below(60) as usize).min(self.cols.into());
        if self.draws != Draws::Words && rng.chance(80) {
            let (mut cell, both) = (CellRepr::BLANK, rng.chance(50));
            cell.fg = [rng.next() as u8, 90, 200];
            for col in col..end {
                if self.draws == Draws::Noise {
                    cell.codepoint = 33 + rng.below(90) as u32;
                    cell.fg = crate::ANSI_PALETTE[rng.below(16) as usize];
                } else {
                    cell.codepoint = if rng.chance(95) { 0x2584 } else { 'x'.into() };
                    let step = rng.below(9) as u8;
                    cell.fg = cell.fg.map(|channel| channel.wrapping_add(step));
                    if both {
                        cell.bg = cell.fg.map(|channel| !channel);
                    }
                }
                self.cells[start + col] = cell;
            }
            col = end;
        }
        while col < end {
            let mut cell = CellRepr::BLANK;
            cell.fg = [
                DEFAULTS,
                crate::ANSI_PALETTE[rng.below(16) as usize],
                [rng.next() as u8, 3, 9],
            ][(rng.below(8) as usize).min(2)];
            if rng.chance(10) {
                cell.bg = crate::ANSI_PALETTE[4];
            }
            for letter in WORDS[rng.below(8) as usize].chars() {
                if col < end {
                    cell.codepoint = letter.into();
                    self.cells[start + col] = cell;
                    col += 1;
                }
            }
        }
        (self.shown.cursor_row, self.shown.cursor_col) = (row, (end as u16).min(self.cols - 1));
    }

    fn scroll(&mut self) {
        let cols = usize::from(self.cols);
        self.cells.copy_within(cols.., 0);
        let last = self.cells.len() - cols;
        self.cells[last..].fill(CellRepr::BLANK);
        self.shown.scroll_serial += 1;
    }

    fn entry(&self, row: u16, left: u16, out: &mut Vec<u8>) {
        let start = usize::from(row) * usize::from(self.cols);
        let cells = &self.cells[start + usize::from(left)..start + usize::from(self.cols)];
        out.extend_from_slice(&row.to_be_bytes());
        out.extend_from_slice(&crate::row_left_field(left, cells).to_be_bytes());
        out.extend_from_slice(&crate::row_cell_count_field(cells).to_be_bytes());
        let at = out.len();
        out.extend_from_slice(&[0, 0]);
        crate::encode_cells(out, cells);
        let len = (out.len() - at - 2) as u16;
        out[at..at + 2].copy_from_slice(&len.to_be_bytes());
    }
}

const DEFAULTS: [u8; 3] = crate::theme::DEFAULT_FOREGROUND;

struct Packet {
    generation: u32,
    seq: u32,
    shown: Shown,
    count: u16,
    rows: Vec<u8>,
    coded: Option<(Vec<u8>, MzTold)>,
}

/// Two ends over a link that loses, delays and reorders, across new generations, resizes and
/// states begun afresh: whatever arrives and is not said to be lost reads as it was sent, and
/// the browser is never asked for a state it cannot reach.
fn session(seed: u64, loss: u64, disorder: u64, steps: u32) -> (usize, usize, usize) {
    let mut rng = Rng(seed);
    let mut screen = Screen::new(80, 24);
    let draws = [Draws::Words, Draws::Pictures, Draws::Noise][(seed % 3) as usize];
    screen.draws = draws;
    let (mut encoder, mut sender) = (MzEncoder::default(), MzSender::default());
    let mut receiver = MzReceiver::default();
    let (mut down, mut up) = (
        VecDeque::<(u32, Packet)>::new(),
        VecDeque::<(u32, u32, u32, Option<MzTold>)>::new(),
    );
    let (mut generation, mut seq) = (1, 0);
    sender.begin_generation(generation);
    let (mut raw, mut coded, mut late) = (0, 0, 0);
    let mut out = Vec::new();
    for now in 0..steps {
        let snapshot = seq == 0 || rng.chance(1);
        if snapshot && seq != 0 && rng.chance(30) {
            screen = Screen::new([80, 120][rng.below(2) as usize], 24);
            screen.draws = draws;
        }
        for _ in 0..rng.below(4) {
            if rng.chance(20) {
                screen.scroll();
            }
            let row = rng.below(screen.rows.into()) as u16;
            screen.write(&mut rng, row);
        }
        let mut rows = Vec::new();
        let mut count = 0;
        for row in 0..screen.rows {
            if snapshot || rng.chance(12) {
                screen.entry(
                    row,
                    if snapshot || rng.chance(50) {
                        0
                    } else {
                        rng.below(70) as u16
                    },
                    &mut rows,
                );
                count += 1;
            }
        }
        let shown = Shown {
            typed: !snapshot && rng.chance(10),
            ..screen.shown
        };
        let mut payload = Vec::new();
        while let Some(&(at, of, seq, told)) = up.front()
            && at <= now
        {
            up.pop_front();
            if of == generation {
                sender.acknowledge(seq, told);
            }
        }
        sender.settle();
        if rng.below(400) == 0 {
            sender.reset();
        }
        let told = (rng.chance(80) && count != 0).then(|| {
            encoder
                .encode(
                    &mut sender,
                    snapshot && seq != 0,
                    shown,
                    count,
                    &rows,
                    &mut payload,
                )
                .expect("rows are rows")
        });
        if snapshot && seq != 0 {
            generation += 1;
            sender.begin_generation(generation);
            seq = 0;
        }
        send(&mut sender, seq, shown, count, &rows, told.is_none());
        raw += rows.len();
        coded += if told.is_some() {
            payload.len()
        } else {
            rows.len()
        };
        let packet = Packet {
            generation,
            seq,
            shown,
            count,
            rows,
            coded: told.map(|told| (payload, told)),
        };
        seq += 1;
        // A snapshot is never lost.
        if packet.seq == 0 || !rng.chance(loss) {
            let at = now
                + 3
                + if rng.chance(disorder) {
                    rng.below(12) as u32
                } else {
                    0
                };
            down.push_back((at, packet));
        }
        let mut held = VecDeque::new();
        while let Some((at, packet)) = down.pop_front() {
            if at > now {
                held.push_back((at, packet));
                continue;
            }
            let Packet {
                generation,
                seq,
                shown,
                count,
                rows,
                coded,
            } = packet;
            let told = coded.as_ref().map(|coded| coded.1);
            if let Some((coded, _)) = coded {
                match receiver.decode(generation, seq, shown, &coded, count, &mut out) {
                    Ok(()) => assert_eq!(out, rows, "seed {seed}, datagram {generation}/{seq}"),
                    Err(MzError::Late) => {
                        late += 1;
                        continue;
                    }
                    Err(error) => panic!("seed {seed}, datagram {generation}/{seq}: {error:?}"),
                }
            } else {
                receiver.keep(generation, seq, shown, count, &rows);
            }
            up.push_back((now + 3, generation, seq, told));
        }
        down = held;
    }
    assert_eq!(receiver.refusals(), 0);
    println!(
        "seed {seed}: {raw} as {coded}, {late} late, sender {} receiver {}",
        sender.bytes(),
        receiver.held_bytes()
    );
    (raw, coded, late)
}

const STEPS: u32 = if cfg!(miri) { 12 } else { 1500 };

#[test]
fn both_ends_agree_on_a_clean_link() {
    for seed in 1..4 {
        let (_, _, late) = session(seed, 0, 0, STEPS);
        assert_eq!(late, 0);
    }
}

#[test]
fn both_ends_agree_under_loss_and_reordering() {
    for seed in 10..if cfg!(miri) { 11 } else { 26 } {
        session(seed, 20, 30, STEPS);
    }
}

fn send(sender: &mut MzSender, seq: u32, shown: Shown, count: u16, rows: &[u8], raw: bool) {
    if seq == 0 {
        sender.sent_snapshot(shown, count, rows, raw);
    } else {
        sender.drop_held();
        let held = sender.hold(shown, count, rows, raw);
        sender.sent(seq, held);
    }
}

/// A sender that knows nothing of the browser, as after a restart, begins where the browser can
/// follow, whatever the browser learnt before and from however many beginnings.
#[test]
fn a_sender_that_starts_over_is_followed() {
    for resets in 0..3 {
        let mut rng = Rng(11);
        let mut screen = Screen::new(80, 24);
        let mut receiver = MzReceiver::default();
        let mut encoder = MzEncoder::default();
        for generation in [4, 5] {
            let mut sender = MzSender::default();
            sender.begin_generation(generation);
            for _ in 0..if generation == 4 { resets } else { 0 } {
                sender.reset();
            }
            for seq in 0..20 {
                screen.write(&mut rng, 3);
                let (mut rows, mut payload, mut out) = (Vec::new(), Vec::new(), Vec::new());
                screen.entry(3, 0, &mut rows);
                let told = encoder.encode(&mut sender, false, screen.shown, 1, &rows, &mut payload);
                send(&mut sender, seq, screen.shown, 1, &rows, false);
                receiver
                    .decode(generation, seq, screen.shown, &payload, 1, &mut out)
                    .unwrap();
                assert_eq!(out, rows);
                sender.acknowledge(seq, told);
                sender.settle();
            }
        }
        assert_eq!(receiver.refusals(), 0);
    }
}

/// A browser that lost its state says so once, and the state begun afresh for it is one it reaches.
#[test]
fn a_browser_that_lost_its_state_is_begun_afresh() {
    let mut rng = Rng(5);
    let mut screen = Screen::new(80, 24);
    let (mut encoder, mut sender) = (MzEncoder::default(), MzSender::default());
    let mut receiver = MzReceiver::default();
    let mut out = Vec::new();
    let mut refused = 0;
    sender.begin_generation(1);
    for seq in 1..80 {
        screen.write(&mut rng, 3);
        let (mut rows, mut payload) = (Vec::new(), Vec::new());
        screen.entry(3, 0, &mut rows);
        let told = encoder.encode(&mut sender, false, screen.shown, 1, &rows, &mut payload);
        send(&mut sender, seq, screen.shown, 1, &rows, false);
        if seq == 40 {
            receiver.clear();
        }
        match receiver.decode(1, seq, screen.shown, &payload, 1, &mut out) {
            Ok(()) => {
                assert_eq!(out, rows);
                sender.acknowledge(seq, told);
                sender.settle();
            }
            Err(error) => {
                assert_eq!(error, MzError::Unresolved);
                refused += 1;
                if refused == 3 {
                    sender.reset();
                }
            }
        }
        assert_eq!(receiver.refusals(), u32::from(refused != 0));
    }
    assert_eq!(refused, 3);
}

/// What a typed row holds before its cursor does not show in how long the frame is: not which
/// letters, nor whether they were typed before.
#[test]
fn a_typed_row_is_as_long_whatever_was_typed() {
    let mut lengths = std::collections::BTreeSet::new();
    // At the start of its row, and up to the last column, where the cursor stays on the last cell.
    for left in [0, 55] {
        let texts = [
            "the quick brown fox jumps",
            "aaaaaaaaaaaaaaaaaaaaaaaaa",
            "zq%7~Kx#v0]pW^2&mL!9j{Qy;",
            "git commit -m git commit ",
        ];
        for text in texts {
            for before in [texts[3], text] {
                let (mut encoder, mut sender) = (MzEncoder::default(), MzSender::default());
                let mut screen = Screen::new(80, 24);
                for (at, letter) in before.bytes().enumerate() {
                    screen.cells[80 * 2 + at].codepoint = letter.into();
                }
                let mut rows = Vec::new();
                screen.entry(2, 0, &mut rows);
                screen.shown.cursor_row = 5;
                // Rows a program wrote, the same whatever is typed.
                let mut fixed = Vec::new();
                Screen::new(80, 24).entry(7, 0, &mut fixed);
                send(&mut sender, 1, screen.shown, 1, &fixed, true);
                sender.acknowledge(1, None);
                sender.settle();
                for (at, letter) in text.bytes().enumerate() {
                    screen.cells[80 * 5 + left + at].codepoint = letter.into();
                }
                screen.shown.cursor_col = (left + text.len()).min(79) as u16;
                for seq in 2..5 {
                    let (mut rows, mut payload) = (Vec::new(), Vec::new());
                    screen.entry(5, 0, &mut rows);
                    let shown = Shown {
                        typed: true,
                        ..screen.shown
                    };
                    let told = encoder.encode(&mut sender, false, shown, 1, &rows, &mut payload);
                    let mut read = Vec::new();
                    if seq == 2 {
                        let mut receiver = MzReceiver::default();
                        receiver.keep(1, 1, screen.shown, 1, &fixed);
                        receiver
                            .decode(1, 2, shown, &payload, 1, &mut read)
                            .unwrap();
                        assert_eq!(read, rows);
                    }
                    lengths.insert((left, seq, payload.len()));
                    send(&mut sender, seq, shown, 1, &rows, false);
                    sender.acknowledge(seq, told);
                    sender.settle();
                }
            }
        }
    }
    assert_eq!(lengths.len(), 6, "{lengths:?}");
}

/// Any bytes at all give rows or a refusal, never a panic.
#[test]
fn blanks_typed_through_the_end_of_a_row_are_as_long_as_letters() {
    let mut lengths = std::collections::BTreeSet::new();
    for end in ["  ", "e ", " e", "qz"] {
        let mut screen = Screen::new(80, 24);
        for (at, letter) in end.bytes().enumerate() {
            screen.cells[80 * 5 + 78 + at].codepoint = letter.into();
        }
        let mut rows = Vec::new();
        screen.entry(5, 0, &mut rows);
        let cells = u16::from_be_bytes([rows[4], rows[5]]) | crate::ROW_FLAG_WRAPPED;
        rows[4..6].copy_from_slice(&cells.to_be_bytes());
        let shown = Shown {
            typed: true,
            cursor_row: 6,
            cursor_col: 1,
            ..screen.shown
        };
        let (mut sender, mut payload) = (MzSender::default(), Vec::new());
        MzEncoder::default().encode(&mut sender, false, shown, 1, &rows, &mut payload);
        lengths.insert(payload.len());
    }
    assert_eq!(lengths.len(), 1, "{lengths:?}");
}

#[test]
fn cells_written_apart_are_the_cells_together() {
    // Letters of few kinds, so neighbours often are alike, and enough of them for every bound.
    let (cols, rows) = (160u16, 150u16);
    let mut rng = Rng(7);
    let mut apart = Vec::new();
    for row in 0..rows {
        for field in [row, 0, cols, 1 + 2 * cols] {
            apart.extend(field.to_be_bytes());
        }
        apart.push(crate::encode::COLOR_MODE_INDEXED);
        for _ in 0..cols {
            apart.extend([0, b'a' + rng.below(20) as u8]);
        }
    }
    let shown = Shown {
        cols,
        rows,
        cursor_col: 0,
        cursor_row: 0,
        scroll_serial: 0,
        typed: false,
    };
    let coded = |cells: &[u8]| {
        let mut payload = Vec::new();
        MzEncoder::default()
            .encode(
                &mut MzSender::default(),
                false,
                shown,
                rows,
                cells,
                &mut payload,
            )
            .expect("the rows code");
        payload
    };
    let payload = coded(&apart);
    let mut together = Vec::new();
    MzReceiver::default()
        .decode(1, 1, shown, &payload, rows, &mut together)
        .expect("the payload reads");
    assert!(together.len() < apart.len());
    assert!(coded(&together) == payload);
}

#[test]
fn garbage_is_refused() {
    let mut rng = Rng(9);
    let mut receiver = MzReceiver::default();
    let mut out = Vec::new();
    for seq in 1..if cfg!(miri) { 20 } else { 20_000 } {
        let mut bytes: Vec<u8> = (0..rng.below(90)).map(|_| rng.next() as u8).collect();
        if let Some(flags) = bytes.first_mut() {
            *flags &= 15;
        }
        let shown = Shown {
            cols: 1 + rng.below(512) as u16,
            rows: 1 + rng.below(256) as u16,
            cursor_col: rng.below(700) as u16,
            cursor_row: rng.below(300) as u16,
            scroll_serial: rng.next() as u32,
            typed: false,
        };
        let count = rng.below(6) as u16;
        let _ = receiver.decode(1 + rng.below(3) as u32, seq, shown, &bytes, count, &mut out);
    }
}

/// Each row's share of the stream adds up to the stream.
#[test]
fn row_costs_add_up() {
    let mut rng = Rng(3);
    let mut screen = Screen::new(120, 40);
    let mut rows = Vec::new();
    for row in 0..40 {
        screen.write(&mut rng, row);
        screen.entry(row, 0, &mut rows);
    }
    let mut encoder = MzEncoder::default();
    let mut out = Vec::new();
    encoder
        .encode(
            &mut MzSender::default(),
            false,
            screen.shown,
            40,
            &rows,
            &mut out,
        )
        .unwrap();
    let bits: u64 = encoder.row_costs().iter().map(|cost| cost.bits).sum();
    let (_, stream) = MzHead::read(&out).unwrap();
    assert!((stream.len() as u32 * 8).abs_diff((bits / 256) as u32) < 48);
    assert_eq!(
        encoder
            .row_costs()
            .iter()
            .map(|cost| cost.raw_bytes)
            .sum::<usize>(),
        rows.len()
    );
}

/// The payload that erases a key is the same whatever the key was, at the end of a line and
/// before more of it.
#[test]
fn an_erasure_is_coded_alike_whatever_it_erased() {
    for rest in ["", "xyz of"] {
        let mut payloads = std::collections::BTreeSet::new();
        for erased in 'a'..='z' {
            let (mut sender, mut receiver) = (MzSender::default(), MzReceiver::default());
            let (mut payload, mut read) = (Vec::new(), Vec::new());
            let before = (format!("wor{rest} "), 3);
            let typed = (format!("wor{erased}{rest}"), 4);
            for (seq, (text, cursor)) in (1..).zip([&before, &typed, &before]) {
                let mut screen = Screen::new(80, 24);
                for (at, letter) in text.bytes().enumerate() {
                    screen.cells[80 * 4 + at].codepoint = letter.into();
                }
                (screen.shown.cursor_row, screen.shown.cursor_col) = (4, *cursor);
                screen.shown.typed = true;
                let mut rows = Vec::new();
                screen.entry(4, 0, &mut rows);
                payload.clear();
                let told = MzEncoder::default().encode(
                    &mut sender,
                    false,
                    screen.shown,
                    1,
                    &rows,
                    &mut payload,
                );
                receiver
                    .decode(1, seq, screen.shown, &payload, 1, &mut read)
                    .expect("a payload");
                assert_eq!(read, rows, "{erased:?} before {rest:?}, datagram {seq}");
                send(&mut sender, seq, screen.shown, 1, &rows, false);
                sender.acknowledge(seq, told);
                sender.settle();
            }
            payloads.insert(payload);
        }
        assert_eq!(payloads.len(), 1, "before {rest:?}");
    }
}

/// Who types, and what the browser has read: every frame is acknowledged before the next.
struct Typist {
    screen: Screen,
    sender: MzSender,
    encoder: MzEncoder,
    receiver: MzReceiver,
    seq: u32,
}

impl Typist {
    fn new(cols: u16, rows: u16) -> Self {
        let mut sender = MzSender::default();
        sender.begin_generation(1);
        Self {
            screen: Screen::new(cols, rows),
            sender,
            encoder: MzEncoder::default(),
            receiver: MzReceiver::default(),
            seq: 1,
        }
    }

    fn put(&mut self, row: u16, col: u16, text: &[u8]) {
        let at = usize::from(row) * usize::from(self.screen.shown.cols) + usize::from(col);
        for (at, &letter) in (at..).zip(text) {
            self.screen.cells[at] = CellRepr::BLANK;
            self.screen.cells[at].codepoint = letter.into();
        }
    }

    /// Show `rows`, and say how long the payload is.
    fn show(
        &mut self,
        rows: impl IntoIterator<Item = u16>,
        cursor: (u16, u16),
        typed: bool,
    ) -> usize {
        (self.screen.shown.cursor_row, self.screen.shown.cursor_col) = cursor;
        let shown = Shown {
            typed,
            ..self.screen.shown
        };
        let (mut bytes, mut count) = (Vec::new(), 0);
        for row in rows {
            self.screen.entry(row, 0, &mut bytes);
            count += 1;
        }
        let mut payload = Vec::new();
        let told = self
            .encoder
            .encode(&mut self.sender, false, shown, count, &bytes, &mut payload);
        let mut read = Vec::new();
        self.receiver
            .decode(1, self.seq, shown, &payload, count, &mut read)
            .expect("the payload reads");
        assert!(read == bytes);
        send(&mut self.sender, self.seq, shown, count, &bytes, false);
        self.sender.acknowledge(self.seq, told);
        self.sender.settle();
        self.seq += 1;
        payload.len()
    }
}

#[test]
fn a_key_does_not_show_in_what_is_told_with_it_or_after_it() {
    const TEXT: &[u8] =
        b"let near = rows.iter().map(|row| row.end).max(); // the quick brown fox jumps over";
    let line = |typist: &mut Typist, row: u16, from: usize| {
        let text: Vec<u8> = (0..80).map(|at| TEXT[(at + from) % TEXT.len()]).collect();
        typist.put(row, 0, &text);
    };
    // What the lines around hold: the same words, others, or nothing.
    for around in 0..3 {
        let mut lengths = std::collections::BTreeSet::new();
        for key in *b" amquvEZ19[~" {
            let begin = || {
                let mut typist = Typist::new(80, 24);
                for row in 0..24 {
                    if around < 2 || row < 4 {
                        line(&mut typist, row, usize::from(row) * 7 * around);
                    }
                }
                typist.show(0..24, (5, 0), false);
                typist
            };
            // In the last column, then the next key on the row below, which goes on with text.
            let mut typist = begin();
            typist.put(5, 79, &[key]);
            lengths.insert((0, typist.show([5], (5, 79), true)));
            typist.put(6, 0, b"m");
            lengths.insert((1, typist.show([5, 6], (6, 1), true)));
            // With the row below it changed too, and once more.
            let mut typist = begin();
            typist.put(5, 9, &[key]);
            line(&mut typist, 6, 3);
            lengths.insert((2, typist.show([5, 6], (5, 10), true)));
            typist.put(5, 10, b"m");
            line(&mut typist, 6, 11);
            lengths.insert((3, typist.show([5, 6], (5, 11), true)));
            // Then return, and the screen scrolls away from under it.
            for step in 4..7 {
                typist.screen.scroll();
                line(&mut typist, 23, step);
                lengths.insert((step, typist.show(0..24, (6, 0), true)));
            }
            // Two typed lines, and an editor puts a line in above them.
            let mut typist = begin();
            for (row, text) in [(5, b"let"), (6, b"now")] {
                typist.put(row, 0, &[b' '; 80]);
                typist.put(row, 0, text);
                typist.put(row, 3, &[key]);
                typist.show([row], (row, 4), true);
            }
            typist.screen.cells.copy_within(5 * 80..23 * 80, 6 * 80);
            typist.put(5, 0, &[b' '; 80]);
            lengths.insert((7, typist.show(5..24, (5, 0), true)));
        }
        assert_eq!(lengths.len(), 8, "{around}: {lengths:?}");
    }
}
