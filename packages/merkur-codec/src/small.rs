//! EXPERIMENT (experiments/small-updates): the compact form of a display
//! datagram, coded against a datagram the browser acknowledged.
//!
//! Both ends keep a [`State`] per display datagram of the Noise session, keyed
//! by its record counter: its header, the adaptive contexts as of it and what
//! its rows ended with. A compact frame names one the browser acknowledged by
//! counter distance and codes only what that state does not predict. The
//! sender names a state at most [`REACH`] counters back; the receiver keeps
//! [`KEEP`], so a frame it cannot resolve arrived more than `KEEP - REACH`
//! datagrams late and is refused as lost.
//!
//! Every symbol goes through one range coder whose output ends at the shortest
//! byte string inside its final interval.

use crate::cell::{HAS_BG, HAS_FG, RLE};
use crate::encode::{COLOR_LITERAL_ESCAPE, COLOR_MODE_LITERAL, FrameHeader, FrameKind};
use crate::mz::{MzItem, entry_items};
use crate::mz::frame::{Cursor, Io, Walk, item};
use crate::mz::model::{Prior as _, static_model};
use crate::mz::nibble::Cdf;
use crate::stream::{StreamHeader, parse_stream_header};
use crate::wire::{STAGED_BODY_OFFSET, WireFrame};
use crate::{DISPLAY_HEADER_FLAG_COMPRESSED_MZ, MSG_TYPE_DISPLAY_PATCH, ROW_PREFIX_BYTES};

/// Arm switches, read once from `MERKUR_SMALL_ARMS`. Measurement only: a
/// shipped design has none.
pub const ARM_HEADER: u32 = 1;
pub const ARM_ECHO: u32 = 2;
pub const ARM_CHECK: u32 = 4;
pub const ARM_BODY: u32 = 8;
/// The check always travels in a control record of its own.
pub const ARM_RECORD: u32 = 16;
/// Records keep their long outer form: isolates it in tests that open one.
pub const ARM_LONG: u32 = 32;

/// The arm a build runs without the variable.
const DEFAULT_ARMS: u32 = ARM_HEADER | ARM_CHECK | ARM_BODY;

pub fn arms() -> u32 {
    static ARMS: std::sync::OnceLock<u32> = std::sync::OnceLock::new();
    *ARMS.get_or_init(|| std::env::var("MERKUR_SMALL_ARMS").ok().and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_ARMS))
}

/// The farthest back, in record counters, a frame names a state.
pub const REACH: u64 = 128;
/// The states a receiver keeps, by record counter.
pub const KEEP: u64 = 256;
/// Raw row bytes past which the row walk is not tried.
const WALK_MAX_ROWS: usize = 600;
/// Acknowledged states one encode tries, newest first.
const CANDIDATES: usize = 2;

pub const KIND_NONE: u8 = 0;
pub const KIND_RAW: u8 = 1;
pub const KIND_MZ: u8 = 2;
pub const KIND_WALK: u8 = 3;
pub const KIND_ECHO: u8 = 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SmallError {
    Corrupt,
    /// The state it names is not held: refused like a lost datagram.
    Unresolved,
}

/// One digest over the rows a frame's sender knows settled.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Check {
    pub rows: [u64; 4],
    pub digest: u64,
}

impl Check {
    #[inline]
    pub fn covers(&self, row: usize) -> bool {
        self.rows.get(row / 64).is_some_and(|word| word >> (row % 64) & 1 == 1)
    }

    /// The digest of the covered rows of `hashes`, in row order.
    pub fn digest_of(rows: &[u64; 4], hashes: impl Iterator<Item = u64>) -> u64 {
        let mut state = xxhash_rust::xxh3::Xxh3Default::new();
        for (row, hash) in hashes.enumerate() {
            if rows.get(row / 64).is_some_and(|word| word >> (row % 64) & 1 == 1) {
                state.update(&hash.to_le_bytes());
            }
        }
        state.digest()
    }
}

// --- range coder -----------------------------------------------------------

const BITS: u32 = 15;
const ONE: u32 = 1 << BITS;

/// Symbols in, bytes out. `low` holds 32 bits and a carry.
struct RangeEncoder<'a> {
    low: u64,
    range: u32,
    out: &'a mut Vec<u8>,
    base: usize,
}

impl<'a> RangeEncoder<'a> {
    fn new(out: &'a mut Vec<u8>) -> Self {
        let base = out.len();
        Self { low: 0, range: u32::MAX, out, base }
    }

    fn carry(&mut self) {
        for byte in self.out[self.base..].iter_mut().rev() {
            *byte = byte.wrapping_add(1);
            if *byte != 0 {
                break;
            }
        }
    }

    #[inline]
    fn symbol(&mut self, start: u32, freq: u32) {
        let unit = self.range >> BITS;
        self.low += u64::from(unit) * u64::from(start);
        self.range = unit * freq;
        if self.low >> 32 != 0 {
            self.low &= 0xffff_ffff;
            self.carry();
        }
        while self.range < 1 << 24 {
            self.out.push((self.low >> 24) as u8);
            self.low = self.low << 8 & 0xffff_ffff;
            self.range <<= 8;
        }
    }

    /// End inside the final interval with the fewest bytes. With `followed`,
    /// whatever bytes come after stay inside it too; without, trailing zero
    /// bytes go, since the decoder reads zeros past the end.
    fn finish(mut self, followed: bool) {
        for kept in 0..=4u32 {
            let shift = 32 - 8 * kept;
            let value = (self.low + (1u64 << shift) - 1) >> shift << shift;
            let slack = if followed { (1u64 << shift) - 1 } else { 0 };
            if value + slack < self.low + u64::from(self.range) {
                if value >> 32 != 0 {
                    self.carry();
                }
                for byte in 0..kept {
                    self.out.push((value >> (24 - 8 * byte)) as u8);
                }
                break;
            }
        }
        if !followed {
            while self.out.len() > self.base && self.out.last() == Some(&0) {
                self.out.pop();
            }
        }
    }
}

struct RangeDecoder<'a> {
    code: u32,
    range: u32,
    buf: &'a [u8],
    at: usize,
}

impl<'a> RangeDecoder<'a> {
    fn new(buf: &'a [u8]) -> Self {
        let mut decoder = Self { code: 0, range: u32::MAX, buf, at: 0 };
        for _ in 0..4 {
            decoder.code = decoder.code << 8 | decoder.byte();
        }
        decoder
    }

    #[inline]
    fn byte(&mut self) -> u32 {
        let byte = self.buf.get(self.at).copied().unwrap_or(0);
        self.at += 1;
        u32::from(byte)
    }

    #[inline]
    fn slot(&self) -> u32 {
        (self.code / (self.range >> BITS)).min(ONE - 1)
    }

    #[inline]
    fn consume(&mut self, start: u32, freq: u32) {
        let unit = self.range >> BITS;
        self.code = self.code.wrapping_sub(unit * start);
        self.range = unit * freq;
        while self.range < 1 << 24 {
            self.code = self.code << 8 | self.byte();
            self.range <<= 8;
        }
    }
}

/// One walk serves both ends: the encoder codes the value given, the decoder
/// returns the one it reads.
trait Coder {
    const ENCODE: bool;
    fn choose(&mut self, start_freq: impl Fn(usize) -> (u32, u32), find: impl Fn(u32) -> usize, s: usize) -> usize;

    /// Code `v` in the adaptive context `p`, the probability of true.
    #[inline]
    fn bit(&mut self, p: &mut u16, v: bool) -> bool {
        let one = u32::from(*p);
        let v = self.choose(|s| if s == 1 { (0, one) } else { (one, ONE - one) }, |slot| usize::from(slot < one), usize::from(v)) == 1;
        *p = if v { *p + ((MAX_P - *p) >> 4) } else { *p - ((*p - MIN_P) >> 4) };
        v
    }

    /// Code the low `bits` of `v`, unmodelled.
    #[inline]
    fn raw(&mut self, bits: u32, v: u64) -> u64 {
        let mut out = 0;
        let mut left = bits;
        while left > 0 {
            let take = left.min(8);
            left -= take;
            let shift = BITS - take;
            let s = (v >> left) as usize & ((1 << take) - 1);
            let s = self.choose(|s| ((s as u32) << shift, 1 << shift), |slot| (slot >> shift) as usize, s);
            out = out << take | s as u64;
        }
        out
    }

    #[inline]
    fn cdf(&mut self, cdf: &Cdf, s: usize) -> usize {
        self.choose(|s| cdf.start_freq(s), |slot| cdf.find(slot), s)
    }

    /// An unsigned value, small ones cheap: exp-Golomb, its length and top
    /// mantissa bit adaptive. Takes [`SMALL`] contexts.
    fn small(&mut self, ctx: &mut [u16], v: u32) -> Result<u32, SmallError> {
        let plus = u64::from(v) + 1;
        let len = 63 - plus.leading_zeros();
        let mut k = 0u32;
        while self.bit(&mut ctx[(k as usize).min(5)], k < len) {
            k += 1;
            if k > 32 {
                return Err(SmallError::Corrupt);
            }
        }
        if k == 0 {
            return Ok(0);
        }
        let top = self.bit(&mut ctx[if k == 1 { 6 } else { 7 }], plus >> (k - 1) & 1 == 1);
        let rest = self.raw(k - 1, plus);
        let value = 1u64 << k | u64::from(top) << (k - 1) | rest;
        u32::try_from(value - 1).map_err(|_| SmallError::Corrupt)
    }

    /// A signed value near zero. Takes [`SIGNED`] contexts.
    fn signed(&mut self, ctx: &mut [u16], v: i32) -> Result<i32, SmallError> {
        if !self.bit(&mut ctx[0], v != 0) {
            return Ok(0);
        }
        let negative = self.bit(&mut ctx[1], v < 0);
        let magnitude = self.small(&mut ctx[2..], v.unsigned_abs().wrapping_sub(1))?.wrapping_add(1);
        Ok(if negative { 0i32.wrapping_sub_unsigned(magnitude) } else { 0i32.wrapping_add_unsigned(magnitude) })
    }
}

const MIN_P: u16 = 40;
const MAX_P: u16 = ONE as u16 - 40;

struct Encode<'a> {
    rc: RangeEncoder<'a>,
    /// Instrumentation: the ideal cost so far, counted only while training.
    bits: f64,
}

impl Coder for Encode<'_> {
    const ENCODE: bool = true;
    #[inline]
    fn choose(&mut self, start_freq: impl Fn(usize) -> (u32, u32), _: impl Fn(u32) -> usize, s: usize) -> usize {
        let (start, freq) = start_freq(s);
        self.rc.symbol(start, freq);
        if training() {
            self.bits -= (f64::from(freq) / f64::from(ONE)).log2();
        }
        s
    }
}

struct Decode<'a> {
    rc: RangeDecoder<'a>,
}

impl Coder for Decode<'_> {
    const ENCODE: bool = false;
    #[inline]
    fn choose(&mut self, start_freq: impl Fn(usize) -> (u32, u32), find: impl Fn(u32) -> usize, _: usize) -> usize {
        let s = find(self.rc.slot());
        let (start, freq) = start_freq(s);
        self.rc.consume(start, freq);
        s
    }
}

// --- contexts --------------------------------------------------------------

const SMALL: usize = 8;
const SIGNED: usize = 10;
/// Counter distances told apart.
const NEAR: usize = 6;

macro_rules! contexts {
    ($($name:ident: $len:expr),* $(,)?) => {
        contexts!(@ 0usize; $($name: $len),*);
    };
    (@ $at:expr; $name:ident: $len:expr $(, $rest:ident: $restlen:expr)*) => {
        const $name: usize = $at;
        contexts!(@ $at + $len; $($rest: $restlen),*);
    };
    (@ $at:expr;) => {
        /// Adaptive contexts a state carries.
        pub const CONTEXTS: usize = $at;
    };
}

contexts! {
    C_ROWLESS: 2 * NEAR,
    C_KIND: 5 * 3,
    C_GENERATION: 1,
    C_SKIP: SIGNED,
    C_FLAGS: 2 * 8 * 2,
    C_INPUT: 2 * NEAR * SIGNED,
    C_HORIZON_ZERO: 2,
    C_HORIZON: 2 * SIGNED,
    C_GRID: 1,
    C_CURSOR_ROW: SIGNED,
    C_CURSOR_HIT: 4,
    C_CURSOR_COL: 2 * SIGNED,
    C_MODES: 1,
    C_SCROLL: SIGNED,
    C_DEMAND: 2 * SIGNED,
    C_PRESENTATION: 2 * SIGNED,
    C_MEMBER: 4 * SMALL,
    C_PRED_SET: 2,
    C_PRED: 2 * SMALL,
    C_ROWS: SMALL,
    C_CLOSURE: 1,
    C_CHECK: 1,
    C_COVER: 4,
    C_MZ_ROWS: SMALL,
    C_MZ_LEN: SMALL,
    C_MZ_PRIOR: 2,
    C_ECHO: SMALL,
    C_AT_CURSOR: 1,
    C_ROW: 2 * SIGNED,
    C_WRAP: 2,
    C_FULL: 2,
    C_RIGHT: SIGNED,
    C_COUNT: NEAR * SMALL,
    C_LEFT: SIGNED,
    C_RIGHT2: SIGNED,
    C_MODE: 2,
    C_HIT: 2,
    C_USES: 1,
}

/// The adaptive contexts a session starts from: what they reach over the
/// training recordings (`experiments/small-updates/training`), never the
/// evaluated ones.
fn initial_contexts() -> [u16; CONTEXTS] {
    let mut out = [ONE as u16 / 2; CONTEXTS];
    for (slot, &p) in out.iter_mut().zip(crate::small_prior::PRIOR) {
        *slot = p.clamp(MIN_P, MAX_P);
    }
    out
}

// --- state -----------------------------------------------------------------

/// The bytes a cell's style takes in an item: its tag without RLE and its
/// colours, with the entry's colour mode.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Style {
    mode: u8,
    tag: u8,
    colors: [u8; 8],
    len: u8,
}

/// What both ends hold of one datagram.
#[derive(Clone)]
pub struct State {
    counter: u64,
    stream: StreamHeader,
    header: FrameHeader,
    kind: u8,
    cover: [u64; 4],
    ctx: [u16; CONTEXTS],
    walk: Walk,
    style: Style,
    row: u16,
    left: u16,
    right: u16,
    wrapped: bool,
    full: bool,
}

impl State {
    fn plain(counter: u64, stream: StreamHeader, header: FrameHeader) -> Self {
        Self {
            counter,
            stream,
            header,
            kind: KIND_NONE,
            cover: [0; 4],
            ctx: initial_contexts(),
            walk: Walk::new(),
            style: Style::default(),
            row: 0,
            left: 0,
            right: 0,
            wrapped: false,
            full: false,
        }
    }
}

/// The input text both ends hold: what the browser sent, by input sequence.
#[derive(Default)]
pub struct InputText {
    chars: std::collections::VecDeque<u32>,
    /// Input sequence and how many characters had been typed through it.
    ends: std::collections::VecDeque<(u32, u64)>,
    total: u64,
}

/// Inputs kept behind the newest echo horizon.
const INPUT_KEEP: usize = 128;
const INPUT_CHARS: usize = 512;

impl InputText {
    /// Input `seq` carried `bytes`.
    pub fn push(&mut self, seq: u32, bytes: &[u8]) {
        for c in String::from_utf8_lossy(bytes).chars() {
            self.chars.push_back(u32::from(c));
            self.total += 1;
        }
        self.ends.push_back((seq, self.total));
        while self.ends.len() > INPUT_KEEP {
            self.ends.pop_front();
        }
        while self.chars.len() > INPUT_CHARS {
            self.chars.pop_front();
        }
    }

    /// The character `back` before the end of input `horizon`; 1 is its last.
    fn before(&self, horizon: u32, back: usize) -> Option<u32> {
        let &(_, end) = self.ends.iter().rev().find(|(seq, _)| *seq == horizon)?;
        let from_newest = usize::try_from(self.total - end).ok()? + back;
        self.chars.get(self.chars.len().checked_sub(from_newest)?).copied()
    }
}

/// MZ's item walk over the compact form's coder: the static model's tables,
/// not adapted within a frame this short.
struct ItemIo<'a, C: Coder> {
    c: &'a mut C,
    hit: Option<(&'a mut u16, u32)>,
}

impl<C: Coder> Io for ItemIo<'_, C> {
    const ENCODE: bool = C::ENCODE;

    #[inline]
    fn nibble(&mut self, key: u32, v: u8) -> u8 {
        self.c.cdf(static_model().hi(key), usize::from(v & 15)) as u8
    }

    #[inline]
    fn byte(&mut self, key: u32, v: u8) -> u8 {
        let h = self.c.cdf(static_model().hi(key), usize::from(v >> 4));
        let l = self.c.cdf(static_model().lo(key, h), usize::from(v & 15));
        (h << 4 | l) as u8
    }

    #[inline]
    fn expected(&mut self, cp: u32) -> Option<u32> {
        let (p, expected) = self.hit.as_mut()?;
        self.c.bit(p, cp == *expected).then_some(*expected)
    }
}

// --- the walk --------------------------------------------------------------

/// A frame being coded or decoded.
struct Frame {
    stream: StreamHeader,
    header: FrameHeader,
    kind: u8,
    check: Option<Check>,
}

#[inline]
fn delta(a: u32, b: u32) -> i32 {
    a.wrapping_sub(b).cast_signed()
}

#[inline]
fn add(base: u16, v: i32) -> Result<u16, SmallError> {
    u16::try_from(i32::from(base).wrapping_add(v)).map_err(|_| SmallError::Corrupt)
}

/// The header: everything but the rows, each field coded as its difference
/// from what the named state predicts.
#[expect(clippy::too_many_lines, reason = "the wire layout, field by field")]
fn walk_header<C: Coder>(c: &mut C, from: &State, next: &mut State, f: &mut Frame) -> Result<(), SmallError> {
    let ctx = &mut next.ctx;
    let distance = next.counter - from.counter;
    let near = (distance as usize).min(NEAR) - 1;
    let was_rowless = usize::from(from.kind == KIND_NONE);
    let rowless = c.bit(&mut ctx[C_ROWLESS + was_rowless * NEAR + near], f.kind == KIND_NONE);
    let class = usize::from(rowless);
    if rowless {
        f.kind = KIND_NONE;
    } else {
        let at = C_KIND + usize::from(from.kind) * 3;
        let v = f.kind.wrapping_sub(1);
        let high = c.bit(&mut ctx[at], v & 2 != 0);
        let low = c.bit(&mut ctx[at + 1 + usize::from(high)], v & 1 != 0);
        f.kind = 1 + (u8::from(high) << 1 | u8::from(low));
    }
    // Identity.
    let same = c.bit(&mut ctx[C_GENERATION], f.stream.generation == from.stream.generation);
    let step = u32::try_from(distance).map_err(|_| SmallError::Corrupt)?;
    if same {
        f.stream.generation = from.stream.generation;
        let expected = from.stream.seq.wrapping_add(step);
        let skip = c.signed(&mut ctx[C_SKIP..C_SKIP + SIGNED], delta(expected, f.stream.seq))?;
        f.stream.seq = expected.wrapping_sub(skip.cast_unsigned());
    } else {
        f.stream.generation = c.raw(32, f.stream.generation.into()) as u32;
        f.stream.seq = c.raw(32, f.stream.seq.into()) as u32;
    }
    f.header.frame_id = f.stream.seq;
    f.header.chunk_index = 0;
    f.header.chunk_count = 1;
    // Patch flags, bit by bit.
    let (flags, old) = (f.header.patch_flags(), from.header.patch_flags());
    let mut read = 0u8;
    for bit in 0..8 {
        let p = &mut ctx[C_FLAGS + class * 16 + bit * 2 + usize::from(old >> bit & 1)];
        read |= u8::from(c.bit(p, flags >> bit & 1 == 1)) << bit;
    }
    f.header.kind = FrameKind::from_patch_flags(read);
    f.header.memory_only = read & crate::PATCH_FLAG_MEMORY_ONLY != 0;
    f.header.presentation_coherent = read & crate::PATCH_FLAG_PRESENTATION_COHERENT != 0;
    f.header.presentation_end = read & crate::PATCH_FLAG_PRESENTATION_END != 0;
    f.header.demand_limited = read & crate::PATCH_FLAG_DEMAND_LIMITED != 0;
    f.header.demand_prompt = read & crate::PATCH_FLAG_DEMAND_PROMPT != 0;
    f.header.demand_awaits_grant = read & crate::PATCH_FLAG_DEMAND_AWAITS_GRANT != 0;
    // Input: which the frame covers, and which its grid answers.
    let at = C_INPUT + (class * NEAR + near) * SIGNED;
    let moved = c.signed(&mut ctx[at..at + SIGNED], delta(f.stream.input_seq, from.stream.input_seq))?;
    f.stream.input_seq = from.stream.input_seq.wrapping_add(moved.cast_unsigned());
    let p = &mut ctx[C_HORIZON_ZERO + usize::from(from.header.echo_horizon == 0)];
    if c.bit(p, f.header.echo_horizon == 0) {
        f.header.echo_horizon = 0;
    } else {
        let at = C_HORIZON + class * SIGNED;
        let behind = c.signed(&mut ctx[at..at + SIGNED], delta(f.stream.input_seq, f.header.echo_horizon))?;
        f.header.echo_horizon = f.stream.input_seq.wrapping_sub(behind.cast_unsigned());
    }
    // Grid and cursor. A cursor that moved one column per input answered is
    // the typist's.
    if c.bit(&mut ctx[C_GRID], (f.header.cols, f.header.rows) == (from.header.cols, from.header.rows)) {
        (f.header.cols, f.header.rows) = (from.header.cols, from.header.rows);
    } else {
        f.header.cols = c.raw(10, f.header.cols.into()) as u16;
        f.header.rows = c.raw(9, f.header.rows.into()) as u16;
        if usize::from(f.header.rows) > crate::MAX_TERMINAL_ROWS || usize::from(f.header.cols) > crate::MAX_TERMINAL_COLUMNS {
            return Err(SmallError::Corrupt);
        }
    }
    let row = c.signed(&mut ctx[C_CURSOR_ROW..C_CURSOR_ROW + SIGNED], i32::from(f.header.cursor_row) - i32::from(from.header.cursor_row))?;
    f.header.cursor_row = add(from.header.cursor_row, row)?;
    let answered = delta(f.header.echo_horizon, from.header.echo_horizon);
    let answered = if f.header.echo_horizon != 0 && from.header.echo_horizon != 0 && (0..512).contains(&answered) { answered } else { 0 };
    let typed = add(from.header.cursor_col, answered)?;
    let at = C_CURSOR_HIT + usize::from(row != 0) * 2 + usize::from(answered == 0);
    if c.bit(&mut ctx[at], f.header.cursor_col == typed) {
        f.header.cursor_col = typed;
    } else {
        let at = C_CURSOR_COL + usize::from(row != 0) * SIGNED;
        let col = c.signed(&mut ctx[at..at + SIGNED], i32::from(f.header.cursor_col) - i32::from(from.header.cursor_col))?;
        f.header.cursor_col = add(from.header.cursor_col, col)?;
    }
    let modes = |h: &FrameHeader| (h.cursor_shape, h.cursor_visible, h.mode_flags);
    if c.bit(&mut ctx[C_MODES], modes(&f.header) == modes(&from.header)) {
        (f.header.cursor_shape, f.header.cursor_visible, f.header.mode_flags) = modes(&from.header);
    } else {
        f.header.cursor_shape = c.raw(4, f.header.cursor_shape.into()) as u8;
        f.header.cursor_visible = c.raw(1, f.header.cursor_visible.into()) as u8;
        f.header.mode_flags = c.raw(9, f.header.mode_flags.into()) as u16;
    }
    let scrolled = c.signed(&mut ctx[C_SCROLL..C_SCROLL + SIGNED], delta(f.header.scroll_serial, from.header.scroll_serial))?;
    f.header.scroll_serial = from.header.scroll_serial.wrapping_add(scrolled.cast_unsigned());
    // Delivery and presentation.
    let at = C_DEMAND + class * SIGNED;
    let demand = c.signed(&mut ctx[at..at + SIGNED], delta(f.header.demand_serial, from.header.demand_serial))?;
    f.header.demand_serial = from.header.demand_serial.wrapping_add(demand.cast_unsigned());
    let at = C_PRESENTATION + class * SIGNED;
    let into = c.signed(&mut ctx[at..at + SIGNED], delta(f.header.frame_id, f.header.presentation_id))?;
    f.header.presentation_id = f.header.frame_id.wrapping_sub(into.cast_unsigned());
    for (index, value) in [&mut f.header.presentation_member_index, &mut f.header.presentation_member_count].into_iter().enumerate() {
        let at = C_MEMBER + (class * 2 + index) * SMALL;
        *value = u16::try_from(c.small(&mut ctx[at..at + SMALL], (*value).into())?).map_err(|_| SmallError::Corrupt)?;
    }
    if c.bit(&mut ctx[C_PRED_SET + class], f.header.row_predecessor_presentation_id != 0) {
        let at = C_PRED + class * SMALL;
        let back = c.small(&mut ctx[at..at + SMALL], f.header.presentation_id.wrapping_sub(f.header.row_predecessor_presentation_id))?;
        f.header.row_predecessor_presentation_id = f.header.presentation_id.wrapping_sub(back);
    } else {
        f.header.row_predecessor_presentation_id = 0;
    }
    f.header.row_count = if rowless {
        0
    } else {
        let more = c.small(&mut ctx[C_ROWS..C_ROWS + SMALL], u32::from(f.header.row_count).wrapping_sub(1))?;
        u16::try_from(more + 1).map_err(|_| SmallError::Corrupt)?
    };
    f.header.closure_digest = if c.bit(&mut ctx[C_CLOSURE], f.header.closure_digest != 0) { c.raw(64, f.header.closure_digest) } else { 0 };
    if c.bit(&mut ctx[C_CHECK], f.check.is_some()) {
        let mut check = f.check.unwrap_or_default();
        let mut before = false;
        for row in 0..usize::from(f.header.rows) {
            let old = from.cover[row / 64] >> (row % 64) & 1 == 1;
            let bit = c.bit(&mut ctx[C_COVER + usize::from(old) * 2 + usize::from(before)], check.covers(row));
            before = bit != old;
            check.rows[row / 64] = check.rows[row / 64] & !(1 << (row % 64)) | u64::from(bit) << (row % 64);
        }
        check.digest = c.raw(64, check.digest);
        next.cover = check.rows;
        f.check = Some(check);
    } else {
        f.check = None;
    }
    Ok(())
}

/// Note what `entry` ended with: the row, its span and its last cell's style.
fn note_entry(next: &mut State, entry: &[u8], cols: u16, items: &mut Vec<MzItem>) {
    let Some((first, mode)) = entry_items(entry, items) else { return };
    let field = |at: usize| u16::from_be_bytes([entry[at], entry[at + 1]]);
    let count = field(4) & crate::ROW_CELL_COUNT_MASK;
    next.row = field(0);
    next.left = field(2);
    next.right = field(2) + count;
    next.wrapped = field(4) & !crate::ROW_CELL_COUNT_MASK != 0;
    next.full = next.left == 0 && count == cols;
    let start = items.len().checked_sub(2).map_or(usize::from(first), |at| usize::from(items[at].end));
    let Some(last) = items.last().and_then(|item| entry.get(start..usize::from(item.end))) else { return };
    let mut at = 1;
    while last.get(at).is_some_and(|byte| byte & 0x80 != 0) {
        at += 1;
    }
    at += 1;
    let from = at;
    for flag in [HAS_FG, HAS_BG] {
        if last[0] & flag != 0 {
            at += if mode == COLOR_MODE_LITERAL { 3 } else if last.get(at) == Some(&COLOR_LITERAL_ESCAPE) { 4 } else { 1 };
        }
    }
    let mut style = Style { mode, tag: last[0] & !RLE, colors: [0; 8], len: (at - from) as u8 };
    if let Some(colors) = last.get(from..at) {
        style.colors[..colors.len()].copy_from_slice(colors);
        next.style = style;
    }
}

/// The entry an echo makes: the last `count` characters of the input the
/// frame's grid answers, in the last style, ending at the cursor.
fn echo_entry(out: &mut Vec<u8>, header: &FrameHeader, style: &Style, input: &InputText, count: u16) -> Option<()> {
    let left = header.cursor_col.checked_sub(count).filter(|_| count > 0)?;
    let start = out.len();
    out.extend_from_slice(&header.cursor_row.to_be_bytes());
    out.extend_from_slice(&left.to_be_bytes());
    out.extend_from_slice(&count.to_be_bytes());
    out.extend_from_slice(&[0, 0, style.mode]);
    let mut back = usize::from(count);
    while back > 0 {
        let c = input.before(header.echo_horizon, back).filter(|c| *c >= 0x20 && *c != 0x7f)?;
        let mut run = 1;
        while run < back && input.before(header.echo_horizon, back - run) == Some(c) {
            run += 1;
        }
        out.push(style.tag | if run > 1 { RLE } else { 0 });
        crate::varint::encode_varint_u32(out, c);
        out.extend_from_slice(&style.colors[..usize::from(style.len)]);
        if run > 1 {
            crate::varint::encode_varint_u32(out, u32::try_from(run).ok()?);
        }
        back -= run;
    }
    let len = u16::try_from(out.len() - start - ROW_PREFIX_BYTES).ok()?;
    out[start + 6..start + 8].copy_from_slice(&len.to_be_bytes());
    Some(())
}

/// The rows: read from `rows` when encoding, appended to `out` when decoding.
#[expect(clippy::too_many_lines, reason = "one arm per kind of body")]
fn walk_rows<C: Coder>(c: &mut C, from: &State, next: &mut State, f: &Frame, input: &InputText, rows: &[u8], out: &mut Vec<u8>, items: &mut Vec<MzItem>) -> Result<(), SmallError> {
    let near = ((next.counter - from.counter) as usize).min(NEAR) - 1;
    match f.kind {
        KIND_RAW => {
            let mut at = 0;
            for _ in 0..f.header.row_count {
                let start = if C::ENCODE { at } else { out.len() };
                let mut len = ROW_PREFIX_BYTES;
                let mut index = 0;
                while index < len {
                    let byte = c.raw(8, if C::ENCODE { u64::from(*rows.get(at).ok_or(SmallError::Corrupt)?) } else { 0 }) as u8;
                    if !C::ENCODE {
                        out.push(byte);
                    }
                    at += 1;
                    index += 1;
                    if index == ROW_PREFIX_BYTES {
                        let src = if C::ENCODE { rows } else { out.as_slice() };
                        len += usize::from(u16::from_be_bytes([src[start + 6], src[start + 7]]));
                    }
                }
                let src = if C::ENCODE { rows } else { out.as_slice() };
                note_entry(next, &src[start..start + len], f.header.cols, items);
            }
            if C::ENCODE && at != rows.len() {
                return Err(SmallError::Corrupt);
            }
        }
        KIND_ECHO => {
            let count = if C::ENCODE { u32::from(u16::from_be_bytes([rows[4], rows[5]])) } else { 1 };
            let count = c.small(&mut next.ctx[C_ECHO..C_ECHO + SMALL], count.wrapping_sub(1))? + 1;
            let mut built = Vec::new();
            let count = u16::try_from(count).map_err(|_| SmallError::Corrupt)?;
            echo_entry(&mut built, &f.header, &from.style, input, count).ok_or(SmallError::Unresolved)?;
            if C::ENCODE && built != rows {
                return Err(SmallError::Corrupt);
            }
            note_entry(next, &built, f.header.cols, items);
            if !C::ENCODE {
                out.extend_from_slice(&built);
            }
        }
        KIND_WALK => {
            let mut at = 0;
            for index in 0..f.header.row_count {
                let (mut row, mut left, mut count, mut wrapped, mut mode) = (0u16, 0u16, 0u16, false, 0u8);
                let mut first = 0usize;
                if C::ENCODE {
                    let entry = rows.get(at..).ok_or(SmallError::Corrupt)?;
                    let (start, m) = entry_items(entry, items).ok_or(SmallError::Corrupt)?;
                    let field = |at: usize| u16::from_be_bytes([entry[at], entry[at + 1]]);
                    (row, left, count, mode) = (field(0), field(2), field(4) & crate::ROW_CELL_COUNT_MASK, m);
                    wrapped = field(4) & !crate::ROW_CELL_COUNT_MASK != 0;
                    first = usize::from(start);
                    if left & (crate::ROW_FLAG_LINKS | crate::ROW_FLAG_GRAPHICS) != 0 {
                        return Err(SmallError::Corrupt);
                    }
                }
                let ctx = &mut next.ctx;
                let cursor = &f.header;
                if index == 0 {
                    if c.bit(&mut ctx[C_AT_CURSOR], row == cursor.cursor_row) {
                        row = cursor.cursor_row;
                    } else {
                        row = add(next.row, c.signed(&mut ctx[C_ROW..C_ROW + SIGNED], i32::from(row) - i32::from(next.row))?)?;
                    }
                } else {
                    let base = next.row.wrapping_add(1);
                    row = add(base, c.signed(&mut ctx[C_ROW + SIGNED..C_ROW + 2 * SIGNED], i32::from(row) - i32::from(base))?)?;
                }
                wrapped = c.bit(&mut ctx[C_WRAP + usize::from(next.wrapped)], wrapped);
                let mut right = left + count;
                let at_cursor = row == cursor.cursor_row;
                if c.bit(&mut ctx[C_FULL + usize::from(next.full)], left == 0 && right == cursor.cols) {
                    (left, right) = (0, cursor.cols);
                } else if at_cursor {
                    right = add(cursor.cursor_col, c.signed(&mut ctx[C_RIGHT..C_RIGHT + SIGNED], i32::from(right) - i32::from(cursor.cursor_col))?)?;
                    let slot = C_COUNT + near * SMALL;
                    let cells = c.small(&mut ctx[slot..slot + SMALL], u32::from(count).wrapping_sub(1))?;
                    left = right.checked_sub(u16::try_from(cells + 1).map_err(|_| SmallError::Corrupt)?).ok_or(SmallError::Corrupt)?;
                } else {
                    left = add(next.left, c.signed(&mut ctx[C_LEFT..C_LEFT + SIGNED], i32::from(left) - i32::from(next.left))?)?;
                    right = add(next.right, c.signed(&mut ctx[C_RIGHT2..C_RIGHT2 + SIGNED], i32::from(right) - i32::from(next.right))?)?;
                }
                count = right.checked_sub(left).filter(|&n| n > 0 && right <= cursor.cols).ok_or(SmallError::Corrupt)?;
                let old_mode = usize::from(next.style.mode & 1);
                mode = u8::from(c.bit(&mut ctx[C_MODE + old_mode], mode != 0));
                let start = out.len();
                if !C::ENCODE {
                    let flag = if wrapped { !crate::ROW_CELL_COUNT_MASK } else { 0 };
                    for field in [row, left, count | flag, 0] {
                        out.extend_from_slice(&field.to_be_bytes());
                    }
                    out.push(mode);
                }
                // Whether the input's text predicts this entry is said, never
                // assumed: a receiver that no longer holds that input refuses
                // the frame instead of reading its bits as something else.
                let mut typed = at_cursor && right == cursor.cursor_col && arms() & ARM_ECHO != 0;
                if typed {
                    let held = input.before(cursor.echo_horizon, usize::from(count)).is_some();
                    typed = c.bit(&mut next.ctx[C_USES], held);
                    if typed && !held {
                        return Err(SmallError::Unresolved);
                    }
                }
                let mut cur = Cursor { src: rows, at: at + first };
                let mut covered = 0u16;
                while covered < count {
                    let hit = &mut next.ctx[C_HIT + usize::from(covered + 1 == count)];
                    let expected = typed.then(|| input.before(cursor.echo_horizon, usize::from(count - covered))).flatten();
                    let mut io = ItemIo { c: &mut *c, hit: expected.map(|cp| (hit, cp)) };
                    covered += item(&mut io, &mut next.walk, mode, &mut cur, out).map_err(|_| SmallError::Corrupt)?;
                }
                if covered != count {
                    return Err(SmallError::Corrupt);
                }
                if C::ENCODE {
                    note_entry(next, &rows[at..cur.at], cursor.cols, items);
                    at = cur.at;
                } else {
                    let len = u16::try_from(out.len() - start - ROW_PREFIX_BYTES).map_err(|_| SmallError::Corrupt)?;
                    out[start + 6..start + 8].copy_from_slice(&len.to_be_bytes());
                    note_entry(next, &out[start..], cursor.cols, items);
                }
            }
            if C::ENCODE && at != rows.len() {
                return Err(SmallError::Corrupt);
            }
        }
        _ => {}
    }
    Ok(())
}

/// An MZ payload's envelope: its decoded length and its own, then its bytes
/// follow the range coder's.
fn walk_mz<C: Coder>(c: &mut C, next: &mut State, rows_len: u32, len: u32) -> Result<(u32, u32), SmallError> {
    let rows_len = c.small(&mut next.ctx[C_MZ_ROWS..C_MZ_ROWS + SMALL], rows_len)?;
    Ok((rows_len, c.small(&mut next.ctx[C_MZ_LEN..C_MZ_LEN + SMALL], len)?))
}

// --- both ends -------------------------------------------------------------

struct Ring {
    slots: Vec<Option<(State, bool)>>,
    newest: Option<u64>,
}

impl Default for Ring {
    fn default() -> Self {
        Self { slots: (0..KEEP).map(|_| None).collect(), newest: None }
    }
}

impl Ring {
    fn put(&mut self, state: State) {
        let counter = state.counter;
        self.newest = Some(self.newest.map_or(counter, |newest| newest.max(counter)));
        // A datagram delivered later than the window keeps nothing.
        if self.newest.is_some_and(|newest| newest - counter < KEEP) {
            self.slots[(counter % KEEP) as usize] = Some((state, false));
        }
    }

    fn get(&self, counter: u64) -> Option<&State> {
        let (state, _) = self.slots[(counter % KEEP) as usize].as_ref()?;
        (state.counter == counter && self.newest? - counter < KEEP).then_some(state)
    }

    fn clear(&mut self) {
        self.slots.fill_with(|| None);
        self.newest = None;
    }
}

/// What an encode chose.
#[derive(Clone, Copy, Debug)]
pub struct Encoded {
    pub kind: u8,
    /// Bytes the body took, estimated for a body coded with the header.
    pub body: usize,
}

/// The sender's half, one per peer and Noise session.
#[derive(Default)]
pub struct SmallSender {
    ring: Ring,
    pub input: InputText,
    trial: Vec<u8>,
    items: Vec<MzItem>,
    /// The highest counter the peer proved it opened.
    pub opened: Option<u64>,
    /// The Noise session the counters belong to.
    pub session: u64,
    /// Training only: distances chosen, 1 first.
    pub distances: Vec<u32>,
    last_from: u64,
    /// Training only: what each header field was, against the state named.
    pub fields: Vec<Vec<i64>>,
    note: Vec<i64>,
}

fn staged_parts(staged: &[u8]) -> Option<(StreamHeader, FrameHeader, &[u8])> {
    Some((parse_stream_header(staged)?, crate::parse_frame_header(staged).ok()?, staged.get(STAGED_BODY_OFFSET..)?))
}

impl SmallSender {
    /// A new Noise session: its counters start over and the peer holds none
    /// of its datagrams. The input text stays.
    pub fn begin_session(&mut self, session: u64) {
        self.ring.clear();
        self.opened = None;
        self.session = session;
    }

    /// The peer acknowledged display datagram `seq` of `generation` as
    /// received, not rebuilt: it opened it, so it holds its state.
    pub fn acknowledged(&mut self, generation: u32, seq: u32) {
        for slot in self.ring.slots.iter_mut().flatten() {
            if (slot.0.stream.generation, slot.0.stream.seq) == (generation, seq) {
                slot.1 = true;
                self.opened = Some(self.opened.map_or(slot.0.counter, |opened| opened.max(slot.0.counter)));
            }
        }
    }

    /// The newest header sent, for a frame that repeats it.
    pub fn last_header(&self) -> Option<(StreamHeader, FrameHeader)> {
        self.ring.newest.and_then(|newest| self.ring.get(newest)).map(|state| (state.stream, state.header))
    }

    /// Datagram `counter` goes out in the full form.
    pub fn sent_plain(&mut self, counter: u64, staged: &[u8]) {
        if let Some((stream, header, _)) = staged_parts(staged) {
            self.ring.put(State::plain(counter, stream, header));
        }
    }

    /// Whether a compact frame could go out as `counter`.
    pub fn can_encode(&self, counter: u64) -> bool {
        self.references(counter).next().is_some()
    }

    fn references(&self, counter: u64) -> impl Iterator<Item = &State> {
        (1..=REACH).filter_map(move |back| {
            let (state, acked) = self.ring.slots[(counter.checked_sub(back)? % KEEP) as usize].as_ref()?;
            (*acked && state.counter == counter - back).then_some(state)
        })
    }

    /// Code the staged frame going out as `counter` into `out` (cleared), or
    /// `None` when it takes the full form. `raw` is the frame's rows
    /// uncompressed when the staged ones are MZ.
    pub fn encode(&mut self, counter: u64, staged: &[u8], raw: Option<&[u8]>, check: Option<&Check>, out: &mut Vec<u8>) -> Option<Encoded> {
        let (stream, header, body) = staged_parts(staged)?;
        if stream.flags & !DISPLAY_HEADER_FLAG_COMPRESSED_MZ != 0
            || header.kind != FrameKind::Delta
            || header.frame_id != stream.seq
            || (header.chunk_index, header.chunk_count) != (0, 1)
            || header.presentation_id.wrapping_sub(header.row_predecessor_presentation_id) == 0
        {
            return None;
        }
        let compressed = stream.flags & DISPLAY_HEADER_FLAG_COMPRESSED_MZ != 0;
        let rows = if compressed { raw } else { Some(body) };
        // A row with links or graphics keeps its own coding.
        let plain_rows = rows.is_some_and(|rows| {
            crate::iter_rows_at(rows, 0, header.row_count).all(|entry| {
                entry.is_ok_and(|entry| entry.graphics.is_empty() && u16::from_be_bytes([rows[entry.offset + 2], rows[entry.offset + 3]]) & crate::ROW_FLAG_LINKS == 0)
            })
        });
        let mut trial = std::mem::take(&mut self.trial);
        let mut items = std::mem::take(&mut self.items);
        out.clear();
        let mut best: Option<(State, u8)> = None;
        let mut kinds = [None; 4];
        if header.row_count == 0 {
            kinds[0] = Some(KIND_NONE);
        } else {
            if compressed {
                kinds[0] = Some(KIND_MZ);
            }
            if let Some(rows) = rows.filter(|_| plain_rows) {
                kinds[1] = (!compressed).then_some(KIND_RAW);
                if arms() & (ARM_ECHO | ARM_BODY) == ARM_ECHO && header.row_count == 1 {
                    kinds[2] = Some(KIND_ECHO);
                }
                if arms() & ARM_BODY != 0 && rows.len() <= WALK_MAX_ROWS {
                    kinds[3] = Some(KIND_WALK);
                }
            }
        }
        let mut found = [None; CANDIDATES];
        for (slot, state) in found.iter_mut().zip(self.references(counter)) {
            *slot = Some(state.counter);
        }
        for at in found.into_iter().flatten() {
            let Some(from) = self.ring.get(at) else { continue };
            for kind in kinds.into_iter().flatten() {
                trial.clear();
                let mut next = State { counter, stream, header, kind, ..from.clone() };
                let mut frame = Frame { stream, header, kind, check: check.copied() };
                let mut c = Encode { rc: RangeEncoder::new(&mut trial), bits: 0.0 };
                let mut header_bits = 0.0;
                let coded = mark(&mut c)
                    .and_then(|()| walk_distance(&mut c, counter - from.counter))
                    .and_then(|_| walk_header(&mut c, from, &mut next, &mut frame))
                    .and_then(|()| {
                        header_bits = c.bits;
                        if kind == KIND_MZ {
                            let rows_len = u32::from_be_bytes(body[..4].try_into().map_err(|_| SmallError::Corrupt)?);
                            walk_mz(&mut c, &mut next, rows_len, body.len() as u32 - 4).map(|_| ())
                        } else {
                            walk_rows(&mut c, from, &mut next, &frame, &self.input, rows.unwrap_or(&[]), &mut Vec::new(), &mut items)
                        }
                    });
                if coded.is_err() {
                    continue;
                }
                let row_bits = c.bits - header_bits;
                c.rc.finish(kind == KIND_MZ);
                if kind == KIND_MZ {
                    trial.extend_from_slice(&body[4..]);
                }
                if best.is_none() || trial.len() < out.len() {
                    std::mem::swap(&mut trial, out);
                    best = Some((next, kind));
                    self.last_from = from.counter;
                    if training() {
                        self.note = fields(from, &stream, &header, counter, kind, header_bits, row_bits);
                    }
                }
            }
        }
        self.trial = trial;
        self.items = items;
        let (state, kind) = best?;
        if training() {
            self.fields.push(std::mem::take(&mut self.note));
            self.distances.push(u32::try_from(counter - self.last_from).unwrap_or(0));
        }
        // Counters the wire form cannot say, or fields past their width, take
        // the full form.
        self.ring.put(state);
        Some(Encoded { kind, body: if kind == KIND_MZ { body.len() - 4 } else { 0 } })
    }
}

/// The first plaintext byte of a full-form display datagram is its message
/// type; a compact frame's first symbol keeps its first byte above every one,
/// at a cost of 0.2 bits. The marker is inside the sealed payload, so it is
/// authenticated with the rest.
fn mark<C: Coder>(c: &mut C) -> Result<(), SmallError> {
    const FULL: u32 = (FULL_FORM_BYTES as u32) << (BITS - 8);
    let compact = c.choose(|s| if s == 1 { (FULL, ONE - FULL) } else { (0, FULL) }, |slot| usize::from(slot >= FULL), 1);
    if compact == 1 { Ok(()) } else { Err(SmallError::Corrupt) }
}

/// First bytes left to full-form message types.
const FULL_FORM_BYTES: u8 = 0x30;
const _: () = assert!(MSG_TYPE_DISPLAY_PATCH < FULL_FORM_BYTES && crate::MSG_TYPE_DISPLAY_FEC_REPAIR < FULL_FORM_BYTES);

/// Whether a display datagram's plaintext is a compact frame.
#[inline]
pub fn is_compact(plaintext: &[u8]) -> bool {
    plaintext.first().is_some_and(|&first| first >= FULL_FORM_BYTES)
}

fn distance_contexts() -> [u16; SMALL] {
    std::array::from_fn(|at| crate::small_prior::DISTANCE.get(at).map_or(ONE as u16 / 2, |&p| p.clamp(MIN_P, MAX_P)))
}

/// How far back the named state is. Coded before any state is known, so with
/// the training set's fixed probabilities.
fn walk_distance<C: Coder>(c: &mut C, distance: u64) -> Result<u64, SmallError> {
    let mut ctx = distance_contexts();
    Ok(u64::from(c.small(&mut ctx, u32::try_from(distance).map_err(|_| SmallError::Corrupt)?.wrapping_sub(1))?) + 1)
}

/// The receiver's half, one per Noise session.
#[derive(Default)]
pub struct SmallReceiver {
    ring: Ring,
    pub input: InputText,
}

impl SmallReceiver {
    pub fn begin_session(&mut self) {
        self.ring.clear();
    }

    /// Datagram `counter` arrived in the full form.
    pub fn received_plain(&mut self, counter: u64, frame: &WireFrame) {
        self.ring.put(State::plain(counter, frame.stream, frame.header));
    }

    /// Decode compact datagram `counter` into the staged frame it stands for,
    /// and keep its state.
    pub fn decode(&mut self, counter: u64, bytes: &[u8], staged: &mut Vec<u8>) -> Result<Option<Check>, SmallError> {
        let (state, check) = self.read(counter, bytes, staged)?;
        self.ring.put(state);
        Ok(check)
    }

    /// [`Self::decode`], keeping nothing: for tests of damaged payloads.
    pub fn probe(&self, counter: u64, bytes: &[u8], staged: &mut Vec<u8>) -> Result<Option<Check>, SmallError> {
        self.read(counter, bytes, staged).map(|(_, check)| check)
    }

    fn read(&self, counter: u64, bytes: &[u8], staged: &mut Vec<u8>) -> Result<(State, Option<Check>), SmallError> {
        let mut c = Decode { rc: RangeDecoder::new(bytes) };
        mark(&mut c)?;
        let distance = walk_distance(&mut c, 1)?;
        if distance > REACH {
            return Err(SmallError::Corrupt);
        }
        let from = counter.checked_sub(distance).and_then(|at| self.ring.get(at)).ok_or(SmallError::Unresolved)?;
        let mut next = State { counter, ..from.clone() };
        let mut frame = Frame { stream: from.stream, header: from.header, kind: 0, check: None };
        walk_header(&mut c, from, &mut next, &mut frame)?;
        let mut rows = Vec::new();
        frame.stream.msg_type = MSG_TYPE_DISPLAY_PATCH;
        frame.stream.flags = 0;
        if frame.kind == KIND_MZ {
            let (rows_len, len) = walk_mz(&mut c, &mut next, 0, 0)?;
            let at = bytes.len().checked_sub(len as usize).ok_or(SmallError::Corrupt)?;
            frame.stream.flags = DISPLAY_HEADER_FLAG_COMPRESSED_MZ;
            rows.extend_from_slice(&rows_len.to_be_bytes());
            rows.extend_from_slice(&bytes[at..]);
        } else {
            walk_rows(&mut c, from, &mut next, &frame, &self.input, &[], &mut rows, &mut Vec::new())?;
        }
        frame.stream.body_len = u32::try_from(crate::FRAME_HEADER_BODY_BYTES + rows.len()).map_err(|_| SmallError::Corrupt)?;
        next.stream = frame.stream;
        next.header = frame.header;
        next.kind = frame.kind;
        let whole = WireFrame { stream: frame.stream, header: frame.header, body_offset: 0 };
        crate::wire::stage_wire_frame(&whole, &rows, staged);
        Ok((next, frame.check))
    }
}

/// A frame's header fields as the header walk sees them, for the entropy
/// estimate; the last two are the bits spent on header and rows, in 1/1000.
fn fields(from: &State, stream: &StreamHeader, h: &FrameHeader, counter: u64, kind: u8, header_bits: f64, row_bits: f64) -> Vec<i64> {
    let o = &from.header;
    let step = (counter - from.counter) as u32;
    let d = |a: u32, b: u32| i64::from(delta(a, b));
    let answered = if h.echo_horizon != 0 && o.echo_horizon != 0 { d(h.echo_horizon, o.echo_horizon) } else { 0 };
    vec![
        i64::from(kind == KIND_NONE), i64::from(from.kind == KIND_NONE), i64::from(step), i64::from(kind),
        d(from.stream.seq.wrapping_add(step), stream.seq), i64::from(h.patch_flags() ^ o.patch_flags()),
        d(stream.input_seq, from.stream.input_seq), if h.echo_horizon == 0 { -1000 } else { d(stream.input_seq, h.echo_horizon) },
        i64::from(h.cursor_row) - i64::from(o.cursor_row), i64::from(h.cursor_col) - i64::from(o.cursor_col) - answered,
        i64::from((h.cursor_shape, h.cursor_visible, h.mode_flags) != (o.cursor_shape, o.cursor_visible, o.mode_flags)),
        d(h.scroll_serial, o.scroll_serial), d(h.demand_serial, o.demand_serial), d(h.frame_id, h.presentation_id),
        i64::from(h.presentation_member_index), i64::from(h.presentation_member_count),
        if h.row_predecessor_presentation_id == 0 { -1 } else { d(h.presentation_id, h.row_predecessor_presentation_id) },
        i64::from(h.row_count), i64::from(h.closure_digest != 0), i64::from((h.cols, h.rows) != (o.cols, o.rows)),
        (header_bits * 1000.0) as i64, (row_bits * 1000.0) as i64,
    ]
}

/// Whether this run collects `small_prior`.
pub fn training() -> bool {
    static ON: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ON.get_or_init(|| std::env::var("MERKUR_SMALL_TRAIN").is_ok())
}

/// The contexts of the newest state, for training [`crate::small_prior`].
pub fn contexts_of(sender: &SmallSender) -> Option<Vec<u16>> {
    sender.ring.newest.and_then(|newest| sender.ring.get(newest)).map(|state| state.ctx.to_vec())
}

#[cfg(test)]
mod tests;
