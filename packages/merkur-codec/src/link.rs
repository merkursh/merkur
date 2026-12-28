//! The compact form a display datagram takes between its frame and its seal.
//!
//! A display frame's wire header ([`crate::wire`]) repeats what the last one said: the same
//! grid, the same modes, a sequence one higher. This module sends only what differs from the
//! header of a datagram the browser acknowledged, as symbols of the same rANS stream the
//! frame's rows are coded in, and rebuilds the exact wire frame on the other side. Everything
//! behind it (parity, retention, staging, the grid) reads that wire frame and is unchanged.
//!
//! # References
//!
//! A datagram names its reference by how many datagram counters back it was sealed. The counter
//! is the session's AEAD nonce, so both ends already agree on it, it never repeats, and it runs
//! on across display generations and carriers. The sender names only a datagram the browser
//! acknowledged as received itself: not rebuilt from parity, and not one that a reliable copy
//! could have stood in for. [`REACH`] bounds the distance.
//!
//! The browser keeps every header it opened from the last `REACH + REPLAY` counters, where
//! `REPLAY` is the AEAD replay window. A datagram the replay window admits is at most `REPLAY - 1`
//! behind the newest one opened, so its reference is at most `REACH + REPLAY - 1` behind, and is
//! held: loss, reordering, duplication, a resync or a carrier change cannot make one unreadable.
//! Both ends drop everything with the Noise session, because the counters start over with it.
//! A reference that names nothing held is refused as a lost datagram and never guessed at.
//!
//! # Layout
//!
//! `state | renormalization bytes | rest`. The state is written most significant byte first, as
//! many bytes as reach `2^23`, or all there are. The symbols are the header's, first to last;
//! what is left of the state after them is the state of the rows' own payload, so a compressed
//! frame pays for one state, not two.

use crate::check::{Rows as RowSet, ScreenCheck};
use crate::mz::{MzEpochDeclaration, next_epoch_id, stream_ways};
use crate::wire::{self, MAX_WIRE_HEADER_BYTES, WireFrame};
use crate::{
    DISPLAY_HEADER_FLAG_COMPRESSED_MZ, FRAME_HEADER_BODY_BYTES, FrameHeader, FrameKind,
    MAX_TERMINAL_ROWS, MSG_TYPE_DISPLAY_PATCH, StreamHeader,
};

#[path = "link_model.rs"]
mod model;
#[path = "link_rows.rs"]
mod rows;
#[path = "link_up.rs"]
pub mod up;

/// Headers a sender holds: one for each counter a reference may name.
const REACHED: usize = 128;
/// How many datagram counters back a reference may lie.
pub const REACH: u64 = REACHED as u64;
/// The AEAD replay window the held headers have to outlast (`REPLAY_WINDOW_BITS`).
pub const REPLAY: usize = 1024;
/// Headers a receiver holds.
const HELD: usize = REACHED + REPLAY;

const PROB_BITS: u32 = 15;
const RANS_L: u32 = 1 << 23;

/// Bytes an MZ payload opens with: the decoded length.
const MZ_LENGTH_BYTES: usize = 4;
/// The declaration bit of an MZ payload's prior byte.
const MZ_DECLARATION: u8 = 0x80;

/// The longest body sent as symbols of the stream; a longer one follows the stream as it is, for
/// three bytes of state.
const CODED_BODY_BYTES: usize = 48;

// What follows the header.
const KIND_NONE: u8 = 0;
const KIND_MZ_ONE: u8 = 1;
const KIND_MZ_TWO: u8 = 2;
const KIND_CODED: u8 = 3;
const KIND_TAIL: u8 = 4;
/// A short body whose rows are walked against the cursor and the last cells written.
const KIND_ROWS: u8 = 5;

/// The tables: a field's first context, in `model::TABLES`. The generator and both walks read
/// this one list.
macro_rules! fields {
    ($($(#[$doc:meta])* $name:ident: $contexts:expr,)*) => {
        /// Each field and how many tables it has, in order.
        const FIELDS: &[(&str, usize)] = &[$((stringify!($name), $contexts),)*];
        fields!(@ 0usize; $($(#[$doc])* $name: $contexts,)*);
    };
    (@ $at:expr; $(#[$doc:meta])* $name:ident: $contexts:expr, $($rest:tt)*) => {
        $(#[$doc])*
        const $name: usize = $at;
        fields!(@ $at + $contexts; $($rest)*);
    };
    (@ $at:expr;) => {
        /// Tables in the model.
        pub const TABLES: usize = $at;
    };
}

fields! {
    KIND: 1,
    DISTANCE: 2,
    /// How far the sequence is from the reference's plus the counter distance.
    SEQ: 2,
    GENERATION: 1,
    INPUT: 16,
    STREAM_FLAGS: 1,
    PATCH_HIGH: 16,
    PATCH_LOW: 32,
    SIZE: 1,
    MODES: 1,
    CURSOR_ROW: 8,
    CURSOR_COL: 16,
    SCROLL: 4,
    ROW_COUNT: 1,
    MEMBER_BACK: 1,
    MEMBER_INDEX: 2,
    MEMBER_COUNT: 2,
    CHUNK: 1,
    PREDECESSOR: 4,
    DEMAND: 2,
    HORIZON: 4,
    HORIZON_BACK: 1,
    CLOSURE: 1,
    ROWS_LENGTH: 4,
    PRIOR: 1,
    DECLARES: 2,
    DECLARED_ID: 1,
    DECLARED_FIRST: 1,
    BODY_LENGTH: 1,
    CHECK: 1,
    CHECK_LEFT_OUT: 1,
    CHECK_ROW: 2,
    WHERE: 1,
    CELL_ROW: 1,
    CELL_LEFT: 1,
    CELL_COUNT: 4,
    WRAP_MODE: 1,
    STYLE: 3,
    STYLE_COLOR: 1,
    CP_CLASS: 3,
    RUN: 1,
    RUN_LENGTH: 1,
    /// Whole milliseconds the daemon held the input this frame is the first to state.
    HOLD: 1,
    /// How far the newest upstream datagram opened has moved, once it is worth saying.
    UPLINK: 1,
    UP_KIND: 1,
    UP_DISTANCE: 2,
    UP_GENERATION: 1,
    UP_SEQ: 2,
    UP_MASK: 2,
    UP_GAP: 2,
    UP_GRANT: 4,
    UP_REFUSALS: 1,
    UP_BASE: 1,
    UP_COUNT: 1,
    UP_FLAGS: 1,
    UP_GEOMETRY: 1,
    UP_LENGTH: 1,
}

/// `HOLD` when there is no telling, or it is longer than the others say.
const HOLD_UNKNOWN: u8 = 15;

/// Why a datagram did not expand.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LinkError {
    /// Its reference is not held. The datagram counts as lost.
    Unresolved,
    /// Not something a sender writes.
    Corrupt,
}

/// What a datagram says beside its frame.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Aside {
    pub check: Option<ScreenCheck>,
    /// One past the newest counter of the browser's compact lane the daemon opened ([`up`]). It
    /// goes out once it is [`up::RESTATE`] past what the reference says; until then the browser
    /// reads the reference's.
    pub uplink: u64,
    /// Whole milliseconds between the arrival of the newest input the frame states and its seal.
    /// Said only by a frame that states newer input than its reference, and up to 14.
    pub hold_ms: Option<u8>,
}

/// What to say beside a frame, as far as it can be: see [`Aside`].
#[derive(Clone, Copy, Debug, Default)]
pub struct Beside {
    pub check: Option<ScreenCheck>,
    pub uplink: u64,
    /// The newest input the daemon has heard of, and how long ago in whole milliseconds. It is
    /// said if that is the input the frame states.
    pub input: Option<(u32, u32)>,
}

/// What a later datagram may be read against.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Head {
    stream: StreamHeader,
    header: FrameHeader,
    /// `Aside::uplink`, as stated.
    uplink: u64,
    /// The prior byte of its rows, without the declaration bit.
    prior: u8,
    /// The last cells written as symbols, by it or by what it was read against.
    spots: rows::Spots,
}

impl Head {
    /// What the first datagram of a session is read against.
    const START: Self = Self {
        stream: StreamHeader {
            msg_type: MSG_TYPE_DISPLAY_PATCH,
            flags: 0,
            body_len: 0,
            seq: 0,
            generation: 1,
            input_seq: 0,
        },
        header: FrameHeader {
            kind: FrameKind::Delta,
            memory_only: false,
            cols: 0,
            rows: 0,
            cursor_col: 0,
            cursor_row: 0,
            cursor_shape: 0,
            cursor_visible: 0,
            mode_flags: 0,
            row_count: 0,
            frame_id: 0,
            presentation_id: 0,
            presentation_member_index: 0,
            presentation_member_count: 0,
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
            echo_horizon: 0,
        },
        uplink: 0,
        prior: 0,
        spots: [rows::Spot::START; 2],
    };

    fn of(frame: &WireFrame, body: &[u8]) -> Self {
        let coded = frame.stream.flags & DISPLAY_HEADER_FLAG_COMPRESSED_MZ != 0;
        let prior = body
            .get(MZ_LENGTH_BYTES)
            .filter(|_| coded)
            .map_or(0, |prior| prior & !MZ_DECLARATION);
        Self {
            stream: frame.stream,
            header: frame.header,
            uplink: 0,
            prior,
            spots: [rows::Spot::START; 2],
        }
    }
}

/// What the newest `N` counters left, by counter. Empty until the first, so that a peer that sends
/// none costs nothing.
struct Ring<T, const N: usize>(Vec<Option<(u64, T)>>);

impl<T, const N: usize> Default for Ring<T, N> {
    fn default() -> Self {
        Self(Vec::new())
    }
}

impl<T: Copy, const N: usize> Ring<T, N> {
    fn place(counter: u64) -> usize {
        usize::try_from(counter % N as u64).unwrap_or(0)
    }

    fn get(&self, counter: u64) -> Option<&T> {
        let (at, value) = self.0.get(Self::place(counter))?.as_ref()?;
        (*at == counter).then_some(value)
    }

    fn put(&mut self, counter: u64, value: Option<T>) {
        if self.0.is_empty() {
            self.0.resize(N, None);
        }
        if let Some(slot) = self.0.get_mut(Self::place(counter)) {
            *slot = value.map(|value| (counter, value));
        }
    }

    fn iter(&self) -> impl Iterator<Item = (u64, &T)> {
        self.0
            .iter()
            .flatten()
            .map(|(counter, value)| (*counter, value))
    }
}

/// The low bits of a value that was written with no more.
const fn low8(value: u32) -> u8 {
    value.to_le_bytes()[0]
}

/// A length or place within one datagram or one grid.
#[expect(clippy::cast_possible_truncation, reason = "neither comes near 2^32")]
const fn low32(value: usize) -> u32 {
    value as u32
}

const fn low16(value: u32) -> u16 {
    let [low, high, ..] = value.to_le_bytes();
    u16::from_le_bytes([low, high])
}

/// How the one walk codes a value: the sender codes the one it is given, the receiver returns
/// the one it read.
trait Io {
    /// A symbol below 16 in table `table`.
    fn symbol(&mut self, table: usize, value: u8) -> u8;
    /// The header is done; what follows describes the rows.
    fn header_done(&mut self) {}
    /// `bits` (at most 8) raw bits.
    fn raw(&mut self, bits: u32, value: u32) -> u32;

    fn word(&mut self, bits: u32, value: u32) -> u32 {
        let mut out = 0;
        let mut left = bits;
        while left > 0 {
            let take = left.min(8);
            left -= take;
            out |= self.raw(take, value >> left & ((1 << take) - 1)) << left;
        }
        out
    }

    fn wide(&mut self, value: u64) -> u64 {
        let mut out = 0;
        for word in value.to_be_bytes().as_chunks::<4>().0 {
            out = out << 32 | u64::from(self.word(32, u32::from_be_bytes(*word)));
        }
        out
    }

    /// Any number, small ones cheaply: 0 to 11 as they are, then 4, 8, 16 or 32 raw bits.
    fn number(&mut self, table: usize, value: u32) -> u32 {
        let class = match value {
            0..=11 => low8(value),
            12..=27 => 12,
            28..=283 => 13,
            284..=65_819 => 14,
            _ => 15,
        };
        let class = self.symbol(table, class);
        let (base, bits) = match class {
            0..=11 => return u32::from(class),
            12 => (12u32, 4),
            13 => (28, 8),
            14 => (284, 16),
            _ => (0, 32),
        };
        base.wrapping_add(self.word(bits, value.wrapping_sub(base)))
    }

    /// `value` as its signed distance from `from`.
    fn near(&mut self, table: usize, from: u32, value: u32) -> u32 {
        from.wrapping_add(unzigzag(
            self.number(table, zigzag(value.wrapping_sub(from))),
        ))
    }
}

const fn zigzag(value: u32) -> u32 {
    (value << 1) ^ 0u32.wrapping_sub(value >> 31)
}

const fn unzigzag(value: u32) -> u32 {
    (value >> 1) ^ 0u32.wrapping_sub(value & 1)
}

/// A context: `value`, at most `top`.
fn upto(value: u32, top: usize) -> usize {
    usize::try_from(value).unwrap_or(usize::MAX).min(top)
}

/// What the rows' payload opens with, in place of its fixed-width form.
#[derive(Clone, Copy, Default)]
struct Rows {
    length: u32,
    prior: u8,
    declaration: Option<MzEpochDeclaration>,
}

/// One datagram as the walk sees it.
#[derive(Clone, Copy)]
struct Unit {
    kind: u8,
    head: Head,
    rows: Rows,
    check: Option<ScreenCheck>,
    /// `Aside::hold_ms`, or `HOLD_UNKNOWN`.
    hold: u8,
    /// The body's length, when it is coded in the stream.
    body: u32,
}

impl Unit {
    const EMPTY: Self = Self {
        kind: KIND_NONE,
        head: Head::START,
        rows: Rows {
            length: 0,
            prior: 0,
            declaration: None,
        },
        check: None,
        hold: HOLD_UNKNOWN,
        body: 0,
    };

    /// Say how `body` follows the header, and return the state its payload starts from and what
    /// comes after the symbols. `None` when it has no compact form.
    fn describe<'a>(&mut self, frame: &WireFrame, body: &'a [u8]) -> Option<(u32, &'a [u8])> {
        if frame.stream.flags & DISPLAY_HEADER_FLAG_COMPRESSED_MZ != 0 {
            let (rows, stream) = read_payload_head(body)?;
            self.kind = if stream_ways(rows.length as usize) == 2 {
                KIND_MZ_TWO
            } else {
                KIND_MZ_ONE
            };
            self.rows = rows;
            let (state, rest) = stream.split_first_chunk::<4>()?;
            return Some((u32::from_be_bytes(*state), rest));
        }
        if body.len() > CODED_BODY_BYTES {
            self.kind = KIND_TAIL;
            return Some((RANS_L, body));
        }
        if !body.is_empty() {
            self.kind = KIND_CODED;
            self.body = low32(body.len());
        } else if frame.header.row_count != 0 {
            return None;
        }
        Some((0, &[]))
    }
}

/// Walk everything after the kind and the distance: `unit` as the sender has it, against
/// `reference`, `distance` counters back (zero when there is none).
#[expect(
    clippy::too_many_lines,
    reason = "one walk serves both ends, so they cannot disagree on a field"
)]
fn walk<I: Io>(io: &mut I, reference: &Head, distance: u32, unit: &Unit) -> Unit {
    let (r, rh) = (&reference.stream, &reference.header);
    let (s, h) = (&unit.head.stream, &unit.head.header);
    let kind = unit.kind;
    let filled = usize::from(kind != KIND_NONE);

    let generation = match io.symbol(
        GENERATION,
        match s.generation.wrapping_sub(r.generation) {
            0 => 0,
            1 => 1,
            _ => 2,
        },
    ) {
        0 => r.generation,
        1 => r.generation.wrapping_add(1),
        _ => io.word(32, s.generation),
    };
    // A generation's sequences start over.
    let due = if generation == r.generation {
        r.seq.wrapping_add(distance)
    } else {
        1
    };
    let seq = io.near(SEQ + usize::from(generation != r.generation), due, s.seq);
    let input_seq = io.near(
        INPUT + filled * 8 + upto(distance, 7),
        r.input_seq,
        s.input_seq,
    );
    let advanced = upto(input_seq.wrapping_sub(r.input_seq), 3);
    let hold = if advanced == 0 {
        HOLD_UNKNOWN
    } else {
        io.symbol(HOLD, unit.hold)
    };
    let coded = if matches!(kind, KIND_MZ_ONE | KIND_MZ_TWO) {
        DISPLAY_HEADER_FLAG_COMPRESSED_MZ
    } else {
        0
    };
    let flags = coded | io.symbol(STREAM_FLAGS, s.flags >> 1) << 1;

    let was = rh.patch_flags();
    let now = h.patch_flags();
    let high = io.symbol(PATCH_HIGH + usize::from(was >> 4), now >> 4);
    let low = io.symbol(PATCH_LOW + filled * 16 + usize::from(was & 15), now & 15);
    let patch = high << 4 | low;
    let coherent = patch & crate::PATCH_FLAG_PRESENTATION_COHERENT != 0;

    let same_size = (h.cols, h.rows) == (rh.cols, rh.rows);
    let (cols, rows) = if io.symbol(SIZE, u8::from(!same_size)) == 0 {
        (rh.cols, rh.rows)
    } else {
        (
            low16(io.word(10, h.cols.into())),
            low16(io.word(9, h.rows.into())),
        )
    };
    let modes = |header: &FrameHeader| {
        (
            header.cursor_shape,
            header.cursor_visible,
            header.mode_flags,
        )
    };
    let (cursor_shape, cursor_visible, mode_flags) =
        if io.symbol(MODES, u8::from(modes(h) != modes(rh))) == 0 {
            modes(rh)
        } else {
            (
                low8(io.word(4, h.cursor_shape.into())),
                low8(io.word(1, h.cursor_visible.into())),
                low16(io.word(9, h.mode_flags.into())),
            )
        };
    let cursor_row = low16(io.near(
        CURSOR_ROW + filled * 4 + advanced,
        rh.cursor_row.into(),
        h.cursor_row.into(),
    ));
    let stayed = usize::from(cursor_row == rh.cursor_row);
    let from = if stayed == 1 { rh.cursor_col } else { 0 };
    let cursor_col = low16(io.near(
        CURSOR_COL + stayed * 8 + filled * 4 + advanced,
        from.into(),
        h.cursor_col.into(),
    ));
    let scroll_serial = io.near(
        SCROLL + upto(cursor_row.abs_diff(rh.cursor_row).into(), 1) * 2 + filled,
        rh.scroll_serial,
        h.scroll_serial,
    );
    let row_count = if kind == KIND_NONE {
        0
    } else {
        low16(io.number(ROW_COUNT, h.row_count.into()))
    };

    let (frame_id, chunk_index, chunk_count) = if io.symbol(
        CHUNK,
        u8::from((h.frame_id, h.chunk_index, h.chunk_count) != (s.seq, 0, 1)),
    ) == 0
    {
        (seq, 0, 1)
    } else {
        (
            io.word(32, h.frame_id),
            low16(io.word(16, h.chunk_index.into())),
            low16(io.word(16, h.chunk_count.into())),
        )
    };
    let presentation_id = io.near(MEMBER_BACK, frame_id, h.presentation_id);
    let member = usize::from(coherent);
    let presentation_member_index =
        low16(io.number(MEMBER_INDEX + member, h.presentation_member_index.into()));
    let presentation_member_count =
        low16(io.number(MEMBER_COUNT + member, h.presentation_member_count.into()));
    // Zero names no predecessor; a distance is never written for one that would read as zero.
    let predecessor = match h.row_predecessor_presentation_id {
        0 => 0,
        id => zigzag(h.presentation_id.wrapping_sub(id)).wrapping_add(1),
    };
    let had = usize::from(rh.row_predecessor_presentation_id != 0);
    let row_predecessor_presentation_id =
        match io.number(PREDECESSOR + member * 2 + had, predecessor) {
            0 => 0,
            back => presentation_id.wrapping_sub(unzigzag(back - 1)),
        };
    let demand_serial = io.near(DEMAND + filled, rh.demand_serial, h.demand_serial);
    let echoed = if rh.echo_horizon == 0 {
        0
    } else {
        1 + upto(input_seq.wrapping_sub(r.input_seq), 2)
    };
    let echo_horizon = match io.symbol(
        HORIZON + echoed,
        match h.echo_horizon {
            same if same == rh.echo_horizon => 0,
            0 => 1,
            same if same == s.input_seq => 2,
            _ => 3,
        },
    ) {
        0 => rh.echo_horizon,
        1 => 0,
        2 => input_seq,
        _ => io.near(HORIZON_BACK, input_seq, h.echo_horizon),
    };
    let closure_digest = if io.symbol(CLOSURE, u8::from(h.closure_digest != 0)) == 0 {
        0
    } else {
        io.wide(h.closure_digest)
    };

    let ahead = unit
        .head
        .uplink
        .saturating_sub(reference.uplink)
        .min(u32::MAX.into());
    let ahead = u32::try_from((ahead + 1).saturating_sub(up::RESTATE)).unwrap_or(u32::MAX);
    let uplink = match io.number(UPLINK, ahead) {
        0 => reference.uplink,
        ahead => reference
            .uplink
            .saturating_add(u64::from(ahead) + up::RESTATE - 1),
    };

    io.header_done();
    let mut rows_out = Rows::default();
    if coded != 0 {
        rows_out = payload_head(io, reference, seq, row_count, &unit.rows);
    }
    let body = if kind == KIND_CODED {
        io.number(BODY_LENGTH, unit.body)
    } else {
        0
    };
    let check = if io.symbol(CHECK, u8::from(unit.check.is_some())) == 0 {
        None
    } else {
        Some(screen_check(io, rows, cursor_row, unit.check))
    };
    Unit {
        kind,
        head: Head {
            stream: StreamHeader {
                msg_type: MSG_TYPE_DISPLAY_PATCH,
                flags,
                body_len: 0,
                seq,
                generation,
                input_seq,
            },
            header: FrameHeader {
                kind: FrameKind::from_patch_flags(patch),
                memory_only: patch & crate::PATCH_FLAG_MEMORY_ONLY != 0,
                cols,
                rows,
                cursor_col,
                cursor_row,
                cursor_shape,
                cursor_visible,
                mode_flags,
                row_count,
                frame_id,
                presentation_id,
                presentation_member_index,
                presentation_member_count,
                row_predecessor_presentation_id,
                presentation_coherent: coherent,
                presentation_end: patch & crate::PATCH_FLAG_PRESENTATION_END != 0,
                chunk_index,
                chunk_count,
                demand_serial,
                demand_limited: patch & crate::PATCH_FLAG_DEMAND_LIMITED != 0,
                demand_prompt: patch & crate::PATCH_FLAG_DEMAND_PROMPT != 0,
                demand_awaits_grant: patch & crate::PATCH_FLAG_DEMAND_AWAITS_GRANT != 0,
                closure_digest,
                scroll_serial,
                echo_horizon,
            },
            uplink,
            prior: rows_out.prior,
            spots: reference.spots,
        },
        rows: rows_out,
        check,
        hold,
        body,
    }
}

/// What an MZ payload opens with: its decoded length, its prior and any epoch it declares.
fn payload_head<I: Io>(
    io: &mut I,
    reference: &Head,
    seq: u32,
    row_count: u16,
    rows: &Rows,
) -> Rows {
    // A row is at least its prefix, its mode and one cell.
    const LEAST_ROW_BYTES: u32 = low32(crate::ROW_PREFIX_BYTES) + 1;
    let least = u32::from(row_count).wrapping_mul(LEAST_ROW_BYTES);
    let length = least.wrapping_add(io.number(
        ROWS_LENGTH + upto(row_count.into(), 4).saturating_sub(1),
        rows.length.wrapping_sub(least),
    ));
    let prior = match io.symbol(
        PRIOR,
        match rows.prior {
            same if same == reference.prior => 0,
            0 => 1,
            next if next == next_epoch_id(reference.prior) => 2,
            _ => 3,
        },
    ) {
        0 => reference.prior,
        1 => 0,
        2 => next_epoch_id(reference.prior),
        _ => low8(io.word(7, rows.prior.into())),
    };
    let declares = io.symbol(
        DECLARES + usize::from(prior != 0),
        u8::from(rows.declaration.is_some()),
    ) != 0;
    let declaration = declares.then(|| {
        let of = rows.declaration.unwrap_or(MzEpochDeclaration {
            id: 1,
            base: 0,
            first: 0,
            datagrams: 0,
        });
        // Almost always the epoch after the one in use, over it.
        let expected = (next_epoch_id(prior), prior);
        let (id, base) = if io.symbol(DECLARED_ID, u8::from((of.id, of.base) != expected)) == 0 {
            expected
        } else {
            (
                low8(io.word(8, of.id.into())),
                low8(io.word(8, of.base.into())),
            )
        };
        let first = io.near(DECLARED_FIRST, seq, of.first);
        MzEpochDeclaration {
            id,
            base,
            first,
            datagrams: io.wide(of.datagrams),
        }
    });
    Rows {
        length,
        prior,
        declaration,
    }
}

/// The rows a check covers, as those of the grid it leaves out, then its hash.
fn screen_check<I: Io>(
    io: &mut I,
    rows: u16,
    cursor_row: u16,
    check: Option<ScreenCheck>,
) -> ScreenCheck {
    let grid = usize::from(rows).min(MAX_TERMINAL_ROWS);
    let mut covered = RowSet::default();
    (0..grid).for_each(|row| covered.insert(row));
    let given = check.unwrap_or(ScreenCheck {
        rows: covered,
        hash: 0,
    });
    let mut left_out = (0..grid).filter(|&row| !given.rows.contains(row));
    let count = io.number(CHECK_LEFT_OUT, low32(left_out.clone().count()));
    // The first is most often the cursor's row, the rest near the one before.
    let mut from = u32::from(cursor_row);
    for index in 0..count.min(low32(grid)) {
        let row = io.near(
            CHECK_ROW + upto(index, 1),
            from,
            low32(left_out.next().unwrap_or(0)),
        );
        covered.remove(row as usize);
        from = row.wrapping_add(1);
    }
    ScreenCheck {
        rows: covered,
        hash: io.wide(given.hash),
    }
}

/// The sender's walk: each symbol's range, for the reverse pass.
struct Write<'a> {
    ranges: &'a mut Vec<u32>,
    /// The same walk with every raw value the highest its bits hold. A higher place never makes
    /// a stream shorter, so this one is as long as any with other values.
    longest: &'a mut Vec<u32>,
    seen: Option<&'a mut Vec<(u16, u8)>>,
    header: usize,
}

impl<'a> Write<'a> {
    fn new(
        ranges: &'a mut Vec<u32>,
        longest: &'a mut Vec<u32>,
        seen: Option<&'a mut Vec<(u16, u8)>>,
    ) -> Self {
        ranges.clear();
        longest.clear();
        Self {
            ranges,
            longest,
            seen,
            header: 0,
        }
    }
}

impl Io for Write<'_> {
    fn header_done(&mut self) {
        self.header = self.ranges.len();
    }

    #[inline]
    fn symbol(&mut self, table: usize, value: u8) -> u8 {
        if let Some(seen) = self.seen.as_deref_mut() {
            seen.push((low16(low32(table)), value));
        }
        let (start, end) = slots(cumulative(table), value & 15);
        let range = start | (end - start) << 16;
        self.ranges.push(range);
        self.longest.push(range);
        value
    }

    #[inline]
    fn raw(&mut self, bits: u32, value: u32) -> u32 {
        let (shift, width) = (PROB_BITS - bits, 1 << (PROB_BITS - bits + 16));
        self.ranges.push(value << shift | width);
        self.longest.push(((1 << bits) - 1) << shift | width);
        value
    }
}

#[inline]
#[expect(
    clippy::indexing_slicing,
    reason = "the walks name tables by the constants the model was generated from"
)]
fn cumulative(table: usize) -> &'static [u16; 16] {
    &model::CUMULATIVE[table]
}

/// The slots of a table a symbol has: its first, and the one past its last.
#[inline]
fn slots(table: &[u16; 16], symbol: u8) -> (u32, u32) {
    let at = |index: usize| {
        table
            .get(index)
            .map_or(1 << PROB_BITS, |&slot| u32::from(slot))
    };
    (at(symbol.into()), at(usize::from(symbol) + 1))
}

/// The receiver's walk.
struct Read<'a> {
    state: u32,
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Read<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        let mut read = Self {
            state: 0,
            bytes,
            at: 0,
        };
        read.fill();
        read
    }

    #[inline]
    fn fill(&mut self) {
        while self.state < RANS_L {
            let Some(&byte) = self.bytes.get(self.at) else {
                return;
            };
            self.state = self.state << 8 | u32::from(byte);
            self.at += 1;
        }
    }

    #[inline]
    fn take(&mut self, start: u32, freq: u32) {
        let slot = self.state & ((1 << PROB_BITS) - 1);
        self.state = freq * (self.state >> PROB_BITS) + slot - start;
        self.fill();
    }
}

impl Io for Read<'_> {
    #[inline]
    fn symbol(&mut self, table: usize, _: u8) -> u8 {
        let table = cumulative(table);
        let slot = self.state & ((1 << PROB_BITS) - 1);
        let above = table
            .iter()
            .filter(|&&start| u32::from(start) <= slot)
            .count();
        let symbol = low8(low32(above.saturating_sub(1)));
        let (start, end) = slots(table, symbol);
        self.take(start, end - start);
        symbol
    }

    #[inline]
    fn raw(&mut self, bits: u32, _: u32) -> u32 {
        let slot = self.state & ((1 << PROB_BITS) - 1);
        let value = slot >> (PROB_BITS - bits);
        self.take(value << (PROB_BITS - bits), 1 << (PROB_BITS - bits));
        value
    }
}

fn raw_bytes(io: &mut Read<'_>, to: &mut [u8]) {
    for byte in to {
        *byte = low8(io.raw(8, 0));
    }
}

/// The least a compact frame takes that shows something: rows, or a cursor that moved, so that a
/// cursor key's frame is as long as a letter's next to it. Moved since the reference, there and
/// back too, so that a frame sent again unacknowledged is as long again. A frame that shows nothing
/// is shorter and is told by it, as it is in the whole form.
pub const LEAST_BYTES: usize = 7;

/// Code `ranges` in front of a stream whose state is `state`, onto `out`.
fn push_stream(ranges: &[u32], mut state: u32, scratch: &mut Vec<u8>, out: &mut Vec<u8>) {
    scratch.clear();
    for &range in ranges.iter().rev() {
        let (start, freq) = (range & 0xffff, range >> 16);
        // At 32768 raw values the frequency is one, never zero.
        let limit = u64::from(freq) << (31 - PROB_BITS);
        while u64::from(state) >= limit {
            scratch.push(low8(state));
            state >>= 8;
        }
        state = ((state / freq) << PROB_BITS) + state % freq + start;
    }
    let written = state.to_be_bytes();
    // Zero bytes in front carry nothing: the reader stops at the bytes it needs.
    let skip = (state.leading_zeros() / 8) as usize;
    out.extend_from_slice(written.get(skip..).unwrap_or(&[]));
    out.extend(scratch.iter().rev());
}

/// [`push_stream`], at least `least` long and, where `longest` holds the same walk with every raw
/// value at its maximum, as long as a stream with any other raw values would be. The zero bytes
/// put in front carry nothing: the reader goes on to the first that does.
fn push_level(
    ranges: &[u32],
    longest: Option<&[u32]>,
    state: u32,
    mut least: usize,
    scratch: &mut Vec<u8>,
    out: &mut Vec<u8>,
) {
    if let Some(longest) = longest {
        push_stream(longest, state, scratch, out);
        least = least.max(out.len());
        out.clear();
    }
    push_stream(ranges, state, scratch, out);
    let short = least.saturating_sub(out.len());
    out.splice(0..0, std::iter::repeat_n(0, short));
}

/// The daemon's half: what the browser holds, and the form a datagram takes against it.
#[derive(Default)]
pub struct LinkSender {
    /// The headers of the last `REACH` datagrams, by counter.
    sent: Ring<Head, REACHED>,
    /// The newest counter the browser acknowledged as received itself.
    acknowledged: Option<u64>,
    ranges: Vec<u32>,
    longest: Vec<u32>,
    scratch: Vec<u8>,
    /// The rows a walk wrote, to compare with those it was given.
    walked: Vec<u8>,
    /// How many of `ranges` the last frame's header took.
    header_symbols: usize,
    /// Every symbol coded, for the model's trainer.
    #[doc(hidden)]
    pub seen: Option<Vec<(u16, u8)>>,
}

impl LinkSender {
    /// The newest datagram counter the browser is known to have opened.
    pub fn acknowledged(&self) -> Option<u64> {
        self.acknowledged
    }

    /// The browser acknowledged `seq` of `generation` as a datagram it received itself.
    pub fn note_acknowledged(&mut self, generation: u32, seq: u32) {
        let mut carried = self
            .sent
            .iter()
            .filter(|(_, head)| head.stream.generation == generation && head.stream.seq == seq);
        // Sealed twice, either copy could be the one that arrived.
        let (Some((sent, _)), None) = (carried.next(), carried.next()) else {
            return;
        };
        if self.acknowledged.is_none_or(|newest| newest < sent) {
            self.acknowledged = Some(sent);
        }
    }

    /// The browser refused a reference. Nothing here should be able to cause that; send against
    /// nothing until it acknowledges something newer.
    pub fn note_refused(&mut self) {
        self.sent = Ring::default();
    }

    fn reference(&self, counter: u64) -> Option<(u32, &Head)> {
        let at = self.acknowledged?;
        let distance = counter
            .checked_sub(at)
            .filter(|distance| (1..=REACH).contains(distance))?;
        Some((u32::try_from(distance).ok()?, self.sent.get(at)?))
    }

    /// Write into `out` the compact form `message` takes in the datagram with this counter.
    /// False when it has none, and goes as it is: a repair, or a frame no smaller this way.
    pub fn compact(
        &mut self,
        counter: u64,
        message: &[u8],
        beside: &Beside,
        out: &mut Vec<u8>,
    ) -> bool {
        out.clear();
        self.ranges.clear();
        let Ok(frame) = wire::parse_wire(message) else {
            return false;
        };
        let body = message.get(frame.body_offset..).unwrap_or(&[]);
        let mut seen = self.seen.take();
        let head = self.compact_frame(counter, &frame, body, beside, seen.as_mut(), out);
        self.seen = seen;
        if out.len() > message.len() {
            return false;
        }
        self.sent.put(counter, head);
        head.is_some()
    }

    /// What the last compact frame's header took, in bytes: its symbols' information.
    pub fn header_bytes(&self) -> f64 {
        self.ranges
            .iter()
            .take(self.header_symbols)
            .map(|range| f64::from(PROB_BITS) - f64::from(range >> 16).log2())
            .sum::<f64>()
            / 8.0
    }

    /// `message` went out as it is in the datagram with this counter.
    pub fn note_full(&mut self, counter: u64, message: &[u8]) {
        self.sent.put(counter, full_head(message));
    }

    fn compact_frame(
        &mut self,
        counter: u64,
        frame: &WireFrame,
        body: &[u8],
        beside: &Beside,
        seen: Option<&mut Vec<(u16, u8)>>,
        out: &mut Vec<u8>,
    ) -> Option<Head> {
        let shown = &frame.header;
        let back = shown
            .presentation_id
            .wrapping_sub(shown.row_predecessor_presentation_id);
        if shown.row_predecessor_presentation_id != 0 && back == 1 << 31 {
            // The one distance whose code is the one for no predecessor.
            return None;
        }
        let mut head = Head::of(frame, body);
        head.uplink = beside.uplink;
        let hold = beside
            .input
            .filter(|&(seq, _)| seq == frame.stream.input_seq)
            .map_or(HOLD_UNKNOWN, |(_, held_ms)| {
                low8(held_ms.min(HOLD_UNKNOWN.into()))
            });
        let mut unit = Unit {
            head,
            check: beside.check,
            hold,
            ..Unit::EMPTY
        };
        let (state, rest) = unit.describe(frame, body)?;
        let reference = self
            .reference(counter)
            .map(|(distance, head)| (distance, *head));
        let (distance, against) = reference.unwrap_or((0, Head::START));
        head.spots = against.spots;
        let cursor = (head.header.cursor_row, head.header.cursor_col);
        if unit.kind == KIND_CODED {
            // Whether the rows have the short form, before anything is written.
            self.walked.clear();
            let mut spots = head.spots;
            let mut io = Write::new(&mut self.ranges, &mut self.longest, None);
            let walked = rows::walk(
                &mut io,
                &mut spots,
                cursor,
                head.header.row_count,
                Some(body),
                &mut self.walked,
            );
            if walked.is_some() && self.walked == body {
                unit.kind = KIND_ROWS;
            }
        }
        let mut io = Write::new(&mut self.ranges, &mut self.longest, seen);
        io.symbol(KIND, unit.kind);
        io.number(DISTANCE + usize::from(unit.kind != KIND_NONE), distance);
        head.uplink = walk(&mut io, &against, distance, &unit).head.uplink;
        if unit.kind == KIND_CODED {
            for &byte in body {
                io.raw(8, byte.into());
            }
        }
        if unit.kind == KIND_ROWS {
            self.walked.clear();
            rows::walk(
                &mut io,
                &mut head.spots,
                cursor,
                head.header.row_count,
                Some(body),
                &mut self.walked,
            )?;
        }
        self.header_symbols = io.header;
        let still = reference.is_some()
            && (1..=u64::from(distance)).all(|back| {
                counter
                    .checked_sub(back)
                    .and_then(|earlier| self.sent.get(earlier))
                    .is_some_and(|head| (head.header.cursor_row, head.header.cursor_col) == cursor)
            });
        let least = if unit.kind == KIND_NONE && still {
            0
        } else {
            LEAST_BYTES
        };
        let longest = matches!(unit.kind, KIND_ROWS | KIND_CODED).then_some(&*self.longest);
        let least = least.saturating_sub(rest.len());
        push_level(&self.ranges, longest, state, least, &mut self.scratch, out);
        out.extend_from_slice(rest);
        Some(head)
    }
}

/// The last cells the browser is known to hold as [`LinkSender`] would name them.
#[derive(Clone, Copy, Debug)]
pub struct HeldCells(rows::Spots);

impl Default for HeldCells {
    fn default() -> Self {
        Self([rows::Spot::START; 2])
    }
}

impl LinkSender {
    /// What the next datagram's rows would be walked against.
    pub fn held_cells(&self) -> HeldCells {
        self.acknowledged
            .and_then(|at| self.sent.get(at))
            .map_or_else(HeldCells::default, |head| HeldCells(head.spots))
    }
}

/// Prices a small body, for the choice between it and its MZ payload.
#[derive(Default)]
pub struct RowsPricer {
    ranges: Vec<u32>,
    longest: Vec<u32>,
    walked: Vec<u8>,
}

impl RowsPricer {
    /// The bits `body` takes as symbols, or `None` when it has no such form.
    pub fn bits(
        &mut self,
        held: &HeldCells,
        cursor: (u16, u16),
        row_count: u16,
        body: &[u8],
    ) -> Option<f64> {
        if body.len() > CODED_BODY_BYTES {
            return None;
        }
        self.walked.clear();
        let mut io = Write::new(&mut self.ranges, &mut self.longest, None);
        rows::walk(
            &mut io,
            &mut { held.0 },
            cursor,
            row_count,
            Some(body),
            &mut self.walked,
        )?;
        (self.walked == body).then(|| {
            self.ranges
                .iter()
                .map(|range| f64::from(PROB_BITS) - f64::from(range >> 16).log2())
                .sum()
        })
    }
}

fn full_head(message: &[u8]) -> Option<Head> {
    let frame = wire::parse_wire(message).ok()?;
    Some(Head::of(&frame, message.get(frame.body_offset..)?))
}

/// The parts of an MZ payload in front of its stream.
fn read_payload_head(body: &[u8]) -> Option<(Rows, &[u8])> {
    let (length, rest) = body.split_first_chunk::<MZ_LENGTH_BYTES>()?;
    let (&prior, mut rest) = rest.split_first()?;
    let mut declaration = None;
    if prior & MZ_DECLARATION != 0 {
        declaration = Some(MzEpochDeclaration::read(rest)?);
        rest = rest.get(MzEpochDeclaration::BYTES..)?;
    }
    let length = u32::from_be_bytes(*length);
    Some((
        Rows {
            length,
            prior: prior & !MZ_DECLARATION,
            declaration,
        },
        rest,
    ))
}

/// The browser's half: the headers it opened, and the frame a datagram stands for.
#[derive(Default)]
pub struct LinkReceiver {
    opened: Ring<Head, HELD>,
}

impl LinkReceiver {
    /// Rebuild into `out` the display frame the datagram with this counter stands for, and return
    /// what it said beside it. Call it for every datagram the AEAD opened, whatever becomes of the
    /// frame after.
    pub fn expand(
        &mut self,
        counter: u64,
        plain: &[u8],
        out: &mut Vec<u8>,
    ) -> Result<Aside, LinkError> {
        out.clear();
        let mut io = Read::new(plain);
        let kind = io.symbol(KIND, 0);
        if kind > KIND_ROWS {
            return Err(LinkError::Corrupt);
        }
        let distance = io.number(DISTANCE + usize::from(kind != KIND_NONE), 0);
        let against = match distance {
            0 => Head::START,
            back if u64::from(back) > REACH => return Err(LinkError::Corrupt),
            back => {
                let at = counter
                    .checked_sub(back.into())
                    .ok_or(LinkError::Unresolved)?;
                *self.opened.get(at).ok_or(LinkError::Unresolved)?
            }
        };
        let mut unit = walk(
            &mut io,
            &against,
            distance,
            &Unit {
                kind,
                ..Unit::EMPTY
            },
        );
        let mut header = [0u8; MAX_WIRE_HEADER_BYTES];
        let Ok(len) = wire::encode_wire_header(&unit.head.stream, &unit.head.header, &mut header)
        else {
            return Err(LinkError::Corrupt);
        };
        out.extend_from_slice(header.get(..len).ok_or(LinkError::Corrupt)?);
        match kind {
            KIND_NONE if io.state == 0 && io.at == plain.len() => {}
            KIND_CODED if unit.body as usize <= CODED_BODY_BYTES => {
                let at = out.len();
                out.resize(at + unit.body as usize, 0);
                raw_bytes(&mut io, out.get_mut(at..).unwrap_or(&mut []));
                if io.state != 0 || io.at != plain.len() {
                    return Err(LinkError::Corrupt);
                }
            }
            KIND_ROWS => {
                let header = unit.head.header;
                let cursor = (header.cursor_row, header.cursor_col);
                rows::walk(
                    &mut io,
                    &mut unit.head.spots,
                    cursor,
                    header.row_count,
                    None,
                    out,
                )
                .ok_or(LinkError::Corrupt)?;
                if io.state != 0 || io.at != plain.len() {
                    return Err(LinkError::Corrupt);
                }
            }
            KIND_TAIL if io.state == RANS_L => {
                out.extend_from_slice(plain.get(io.at..).unwrap_or(&[]))
            }
            KIND_MZ_ONE | KIND_MZ_TWO => {
                let rows = unit.rows;
                out.extend_from_slice(&rows.length.to_be_bytes());
                match rows.declaration {
                    Some(declaration) => {
                        out.push(rows.prior | MZ_DECLARATION);
                        declaration.write(out);
                    }
                    None => out.push(rows.prior),
                }
                out.extend_from_slice(&io.state.to_be_bytes());
                out.extend_from_slice(plain.get(io.at..).unwrap_or(&[]));
            }
            _ => return Err(LinkError::Corrupt),
        }
        let mut head = unit.head;
        head.stream.body_len = low32(FRAME_HEADER_BODY_BYTES + out.len() - len);
        self.opened.put(counter, Some(head));
        let hold_ms = Some(unit.hold).filter(|&held| held < HOLD_UNKNOWN);
        Ok(Aside {
            check: unit.check,
            uplink: unit.head.uplink,
            hold_ms,
        })
    }

    /// A display frame arrived in its full form: hold its header like any other's.
    pub fn note_full(&mut self, counter: u64, message: &[u8]) {
        if let Some(head) = full_head(message) {
            self.opened.put(counter, Some(head));
        }
    }
}

#[path = "link_train.rs"]
mod train;
#[doc(hidden)]
pub use train::{model_source, price};

#[cfg(test)]
#[path = "link_tests.rs"]
mod tests;
