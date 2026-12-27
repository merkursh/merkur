//! The frame walk: every field of the row layout coded in its own adaptive
//! context, in the order the decoder rebuilds the bytes, with copies of items
//! the receiver already holds — earlier in the same frame, or in a complete row
//! of an acknowledged datagram.
//!
//! One generic walk serves the encoder, its cost estimate and the decoder, so
//! the two ends cannot disagree on what a field is or where it is coded.

use super::model::{
    F_BACK, F_BLOCK, F_BLOCK_MTF, F_COLOR_MTF, F_COUNT, F_DCOLOR, F_GRAPHICS, F_ITEMS, F_LEFT,
    F_LINK, F_LOW7, F_MODE, F_PALETTE, F_ROW, F_RUN, F_SAME_BLOCK, F_SEG, F_SEQ, F_SRC_ITEM,
    F_SRC_KIND, F_SRC_ROW, F_TAG, Prior, key, static_model,
};
use super::nibble::{self, Coder, Decoder, Tables};
use super::session::{Layered, MzEpochDeclaration, SessionModel};
use crate::varint::{decode_varint_u32, encode_varint_u32};
use crate::{
    LINK_SPAN_BYTES, LINK_TABLE_COUNT_BYTES, MAX_GRAPHICS_SECTION_BYTES, MAX_TERMINAL_COLUMNS,
    ROW_CELL_COUNT_MASK, ROW_FLAG_GRAPHICS, ROW_FLAG_LINKS, ROW_PREFIX_BYTES,
};

/// Decoded row bytes from which a frame codes with two interleaved states. Below it the
/// second state costs more than the overlap buys: its own four bytes, and the start from
/// nothing that only a state alone has (`nibble::floor`).
pub const MZ_TWO_STATE_MIN_ROW_BYTES: usize = 1024;

const HAS_FG: u8 = crate::cell::HAS_FG;
const HAS_BG: u8 = crate::cell::HAS_BG;
const RLE: u8 = crate::cell::RLE;
const COLOR_LITERAL_ESCAPE: u8 = crate::encode::COLOR_LITERAL_ESCAPE;
const COLOR_MODE_LITERAL: u8 = crate::encode::COLOR_MODE_LITERAL;
/// The bytes of a graphics section's length, which the row layout writes
/// after the row's cells.
const GRAPHICS_LENGTH_BYTES: usize = 4;

const SEG_ITEM: u8 = 0;
const SEG_COPY: u8 = 1;
const SEG_REPCOPY: u8 = 2;
/// The segment context at the start of a row.
const SEG_START: u32 = 3;
/// The prior byte's flag: an epoch declaration follows it.
const DECLARATION: u8 = 0x80;
const SRC_FRAME: u8 = 0;
/// A complete row of an acknowledged datagram of the frame's generation, named
/// by its sequence distance back from the frame's presentation id.
const SRC_HISTORY: u8 = 1;
/// A complete row of an acknowledged datagram of the generation before the
/// frame's, named by its sequence: a snapshot's own sequence is 0.
const SRC_PREVIOUS: u8 = 2;
/// A colour's recency hit is its position; these are its misses.
const COLOR_RECENT: usize = 14;
const COLOR_MISS_PALETTE: u8 = 14;
const COLOR_MISS_RGB: u8 = 15;
/// Recent character blocks a new block is coded against; 15 is a miss.
const BLOCKS_RECENT: usize = 15;
const BLOCK_MISS: u8 = 15;
/// The fewest items a copy covers.
const COPY_MIN_ITEMS: usize = 2;

/// Why a payload did not decode.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MzError {
    /// The payload is not one the encoder writes.
    Corrupt,
    /// A copy or prior names something this receiver does not hold: a row
    /// whose datagram retired, or a session epoch it never built. The frame is
    /// refused like a lost one.
    Unresolved,
}

/// One item of a row-layout entry: where its bytes end within the entry, and
/// how many cells the entry's items through it cover.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct MzItem {
    pub end: u16,
    pub cells: u16,
}

/// A row-layout entry seen as items, for copies out of it.
#[derive(Clone, Copy)]
pub struct MzRow<'a> {
    pub entry: &'a [u8],
    /// Where the first item starts.
    pub first: u16,
    pub items: &'a [MzItem],
    pub mode: u8,
    /// Each item's [`item_hash`], where the encoder keeps them; empty where a
    /// row is only read.
    pub hashes: &'a [u64],
}

impl MzRow<'_> {
    #[inline]
    fn item_start(&self, item: usize) -> usize {
        if item == 0 {
            usize::from(self.first)
        } else {
            self.items.get(item - 1).map_or(usize::MAX, |it| usize::from(it.end))
        }
    }

    #[inline]
    fn cells_before(&self, item: usize) -> u16 {
        if item == 0 { 0 } else { self.items.get(item - 1).map_or(0, |it| it.cells) }
    }

    /// The bytes and cells of items `from..from + count`, or `None` past the
    /// row's items.
    #[inline]
    fn span(&self, from: usize, count: usize) -> Option<(&[u8], u16)> {
        let last = self.items.get((from + count).checked_sub(1)?)?;
        let start = self.item_start(from);
        let bytes = self.entry.get(start..usize::from(last.end))?;
        Some((bytes, last.cells - self.cells_before(from)))
    }

    #[inline]
    fn item_bytes(&self, item: usize) -> Option<&[u8]> {
        self.entry.get(self.item_start(item)..usize::from(self.items.get(item)?.end))
    }
}

/// Parse `entry`'s items into `items` (cleared first): `(first item offset,
/// mode)`, or `None` for bytes that are not a row-layout entry.
pub fn entry_items(entry: &[u8], items: &mut Vec<MzItem>) -> Option<(u16, u8)> {
    items.clear();
    let prefix: &[u8; ROW_PREFIX_BYTES] = entry.get(..ROW_PREFIX_BYTES)?.try_into().ok()?;
    let left_field = u16::from_be_bytes([prefix[2], prefix[3]]);
    let cells = usize::from(u16::from_be_bytes([prefix[4], prefix[5]]) & ROW_CELL_COUNT_MASK);
    let body_end = ROW_PREFIX_BYTES + usize::from(u16::from_be_bytes([prefix[6], prefix[7]]));
    let mut at = ROW_PREFIX_BYTES;
    if left_field & ROW_FLAG_LINKS != 0 {
        let spans = usize::from(u16::from_be_bytes([*entry.get(at)?, *entry.get(at + 1)?]));
        at += LINK_TABLE_COUNT_BYTES + spans * LINK_SPAN_BYTES;
    }
    let mode = *entry.get(at)?;
    if mode > COLOR_MODE_LITERAL {
        return None;
    }
    at += 1;
    let first = u16::try_from(at).ok()?;
    let mut covered = 0usize;
    while covered < cells {
        let tag = *entry.get(at)?;
        at += 1;
        let cp = decode_varint_u32(entry, &mut at).ok()?;
        if cp > 0x10ffff {
            return None;
        }
        for flag in [HAS_FG, HAS_BG] {
            if tag & flag != 0 {
                at += color_width(mode, *entry.get(at)?);
            }
        }
        covered += if tag & RLE != 0 {
            let run = decode_varint_u32(entry, &mut at).ok()? as usize;
            if run == 0 || run > MAX_TERMINAL_COLUMNS {
                return None;
            }
            run
        } else {
            1
        };
        items.push(MzItem {
            end: u16::try_from(at).ok()?,
            cells: u16::try_from(covered).ok()?,
        });
    }
    (covered == cells && at == body_end && at <= entry.len()).then_some((first, mode))
}

#[inline]
fn color_width(mode: u8, first: u8) -> usize {
    if mode == COLOR_MODE_LITERAL {
        3
    } else if first == COLOR_LITERAL_ESCAPE {
        4
    } else {
        1
    }
}

/// Pair hashes are already uniform: the map keys on them as they are.
#[derive(Default)]
struct PairHasher(u64);

impl std::hash::Hasher for PairHasher {
    fn finish(&self) -> u64 {
        self.0
    }

    fn write(&mut self, bytes: &[u8]) {
        for &byte in bytes {
            self.0 = self.0.rotate_left(8) ^ u64::from(byte);
        }
    }

    fn write_u64(&mut self, value: u64) {
        self.0 = value;
    }
}

type BuildPair = std::hash::BuildHasherDefault<PairHasher>;

/// The hash a copy is found by: of one item's bytes.
#[inline]
pub fn item_hash(bytes: &[u8]) -> u64 {
    xxhash_rust::xxh3::xxh3_64(bytes)
}

/// The hash of two consecutive items, which every copy starts with.
#[inline]
pub fn pair_hash(first: u64, second: u64) -> u64 {
    first ^ second.rotate_left(29).wrapping_mul(0x9e37_79b9_7f4a_7c15)
}

/// What a receiver holds for copies and priors.
pub trait MzSources {
    /// The complete row a datagram carried at `row`, as items: of the frame's
    /// generation `back` datagrams before its presentation id, or with
    /// `previous`, of the generation before it, datagram `back`.
    /// `Unresolved` when it is not held.
    fn row(&self, previous: bool, back: u32, row: u16) -> Result<MzRow<'_>, MzError>;
    /// Session epoch `id`, when held.
    fn epoch(&self, id: u8) -> Option<&SessionModel>;
}

/// A place a run of items might be copied from: item `item` of the complete
/// row a datagram carried at `row`, named as [`MzSources::row`] names it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MzCandidate {
    pub previous: bool,
    pub back: u32,
    pub row: u16,
    pub item: u16,
}

/// What the encoder may copy from beyond its own frame: complete rows the
/// receiver holds, found by the pair hash of the items a copy starts with.
pub trait MzMatches {
    /// Visit candidates in priority order, resolving each row once. Stop when
    /// `visit` returns false; an unresolved source is never visited.
    fn candidates(&self, pair: u64, visit: impl FnMut(MzCandidate, MzRow<'_>) -> bool);
}

/// No history: copies come only from the frame itself.
pub struct NoHistory;

impl MzMatches for NoHistory {
    fn candidates(&self, _: u64, _: impl FnMut(MzCandidate, MzRow<'_>) -> bool) {}
}

/// How many interleaved states a payload of `rows_len` decoded bytes has.
#[inline]
pub fn stream_ways(rows_len: usize) -> usize {
    if rows_len >= MZ_TWO_STATE_MIN_ROW_BYTES { 2 } else { 1 }
}

/// What a one-state stream carries, in bits: its state's, then its bytes'.
pub fn stream_bits(stream: &[u8]) -> f64 {
    let state = stream
        .first_chunk::<4>()
        .map_or(0, |state| u32::from_be_bytes(*state));
    f64::from(32 - state.leading_zeros()) + 8.0 * stream.len().saturating_sub(4) as f64
}

#[inline]
fn zigzag(value: i32) -> u32 {
    ((value << 1) ^ (value >> 31)).cast_unsigned()
}

#[inline]
fn unzigzag(value: u32) -> i32 {
    (value >> 1).cast_signed() ^ -(value & 1).cast_signed()
}

/// A colour channel's wrapping difference, zigzagged into a byte.
#[inline]
fn zigzag8(value: i8) -> u8 {
    ((value << 1) ^ (value >> 7)).cast_unsigned()
}

#[inline]
fn unzigzag8(value: u8) -> i8 {
    (value >> 1).cast_signed() ^ -(value & 1).cast_signed()
}

/// The class of a 128-character block: ASCII, alphabets, CJK and Hangul,
/// and symbols (punctuation, box drawing, braille, emoji).
#[inline]
fn block_class(block: u32) -> u32 {
    match block {
        0 => 0,
        0x01..=0x3f => 1,
        0x60..=0x1ff => 2,
        _ => 3,
    }
}

/// A colour as a slot remembers it: a palette index, or 24-bit with bit 24.
type Color = u32;
const RGB: Color = 1 << 24;

/// One colour slot's recent colours, most recent first.
#[derive(Clone, Copy)]
struct Slot {
    recent: [Color; COLOR_RECENT],
    len: u8,
    last_rgb: [u8; 3],
    prev_symbol: u8,
}

impl Slot {
    const fn new() -> Self {
        Self {
            recent: [0; COLOR_RECENT],
            len: 0,
            last_rgb: [0; 3],
            prev_symbol: COLOR_MISS_RGB + 1,
        }
    }

    /// Compares every colour at once: a search that stops at a hit costs a miss, which
    /// gradients are made of, fourteen branches.
    #[inline]
    fn position(&self, color: Color) -> Option<usize> {
        let mut hits = 0u32;
        for (at, &held) in self.recent.iter().enumerate() {
            hits |= u32::from(held == color) << at;
        }
        hits &= (1 << self.len) - 1;
        (hits != 0).then(|| hits.trailing_zeros() as usize)
    }

    #[inline]
    fn promote(&mut self, color: Color, at: Option<usize>) {
        if at == Some(0) {
            return;
        }
        let end = at.unwrap_or_else(|| {
            if usize::from(self.len) < COLOR_RECENT {
                self.len += 1;
            }
            usize::from(self.len) - 1
        });
        self.recent.copy_within(0..end, 1);
        self.recent[0] = color;
    }
}

/// A copy's displacement: what a repeated copy reuses.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Displacement {
    kind: u8,
    /// Entries back within the frame, datagrams back, or the previous
    /// generation's datagram.
    back: u32,
    /// Source row minus target row (history only).
    row_offset: i32,
    /// Source item minus target item.
    item_offset: i32,
}

impl Displacement {
    const NONE: Self = Self { kind: 0, back: 0, row_offset: 0, item_offset: 0 };
}

/// No entry yet.
const LEFT_NONE: u32 = 0;
/// The entry began at column 0.
const LEFT_ZERO: u32 = 1;
/// The entry began further in.
const LEFT_INSIDE: u32 = 2;

/// Contexts carried through a frame.
#[derive(Clone, Copy)]
struct Walk {
    prev_row: u16,
    /// Where the entry before began: [`LEFT_NONE`], [`LEFT_ZERO`] or [`LEFT_INSIDE`].
    prev_left: u32,
    prev_mode: u32,
    prev_tag: u32,
    prev_cp: u32,
    prev_same: u32,
    blocks: [u32; BLOCKS_RECENT],
    blocks_len: u8,
    slots: [Slot; 2],
    prev_seg: u32,
    prev_kind: u32,
    last_copy: Option<Displacement>,
}

impl Walk {
    fn new() -> Self {
        Self {
            prev_row: u16::MAX,
            prev_left: LEFT_NONE,
            prev_mode: 2,
            prev_tag: 0x100,
            prev_cp: u32::from(b' '),
            prev_same: 2,
            blocks: [0; BLOCKS_RECENT],
            blocks_len: 1,
            slots: [Slot::new(); 2],
            prev_seg: SEG_START,
            prev_kind: 2,
            last_copy: None,
        }
    }
}

/// How the walk codes a value: the encoder codes the value it is given, the
/// estimate prices it, the decoder decodes one. `ENCODE` says whether the
/// walk reads values from the source bytes or writes them to the output.
trait Io {
    const ENCODE: bool;
    fn nibble(&mut self, key: u32, v: u8) -> u8;
    fn byte(&mut self, key: u32, v: u8) -> u8;
}

/// Pack a coded symbol for a session fold: `key << 9 | low << 8 | h << 4 | s`.
#[inline]
fn trace_entry(key: u32, low: bool, h: u8, s: u8) -> u32 {
    key << 9 | u32::from(low) << 8 | u32::from(h) << 4 | u32::from(s)
}

struct EncodeIo<'c, 'p, P: Prior> {
    coder: &'c mut Coder<'p, P>,
    trace: Option<&'c mut Vec<u32>>,
}

impl<P: Prior> Io for EncodeIo<'_, '_, P> {
    const ENCODE: bool = true;

    #[inline]
    fn nibble(&mut self, key: u32, v: u8) -> u8 {
        self.coder.nibble(key, v);
        if let Some(trace) = self.trace.as_deref_mut() {
            trace.push(trace_entry(key, false, 0, v));
        }
        v
    }

    #[inline]
    fn byte(&mut self, key: u32, v: u8) -> u8 {
        self.coder.byte(key, v);
        if let Some(trace) = self.trace.as_deref_mut() {
            trace.extend_from_slice(&[
                trace_entry(key, false, 0, v >> 4),
                trace_entry(key, true, v >> 4, v & 15),
            ]);
        }
        v
    }
}

/// Prices values against the tables as they stand, changing nothing.
struct EstimateIo<'c, 'p, P: Prior> {
    coder: &'c mut Coder<'p, P>,
    bits: u64,
}

impl<P: Prior> Io for EstimateIo<'_, '_, P> {
    const ENCODE: bool = true;

    #[inline]
    fn nibble(&mut self, key: u32, v: u8) -> u8 {
        self.bits += u64::from(self.coder.nibble_cost(key, v));
        v
    }

    #[inline]
    fn byte(&mut self, key: u32, v: u8) -> u8 {
        self.bits += u64::from(self.coder.byte_cost(key, v));
        v
    }
}

struct DecodeIo<'d, 'p, 'b, P: Prior> {
    decoder: &'d mut Decoder<'p, 'b, P>,
    trace: Option<&'d mut Vec<u32>>,
}

impl<P: Prior> Io for DecodeIo<'_, '_, '_, P> {
    const ENCODE: bool = false;

    #[inline]
    fn nibble(&mut self, key: u32, _: u8) -> u8 {
        let v = self.decoder.nibble(key);
        if let Some(trace) = self.trace.as_deref_mut() {
            trace.push(trace_entry(key, false, 0, v));
        }
        v
    }

    #[inline]
    fn byte(&mut self, key: u32, _: u8) -> u8 {
        let v = self.decoder.byte(key);
        if let Some(trace) = self.trace.as_deref_mut() {
            trace.push(trace_entry(key, false, 0, v >> 4));
            trace.push(trace_entry(key, true, v >> 4, v & 15));
        }
        v
    }
}

/// Where the walk reads values (encoding) and writes bytes (decoding).
struct Cursor<'s> {
    src: &'s [u8],
    at: usize,
}

impl Cursor<'_> {
    #[inline]
    fn next(&mut self) -> Result<u8, MzError> {
        let byte = *self.src.get(self.at).ok_or(MzError::Corrupt)?;
        self.at += 1;
        Ok(byte)
    }
}

/// Code a varint, its bytes in `field` by index from `aux`.
#[inline]
fn varint<I: Io>(io: &mut I, field: u32, aux: u32, value: u32) -> Result<u32, MzError> {
    let mut out = 0u32;
    let mut remaining = value;
    for index in 0..5u32 {
        let v = if I::ENCODE {
            let low = (remaining & 0x7f) as u8;
            remaining >>= 7;
            if remaining != 0 { low | 0x80 } else { low }
        } else {
            0
        };
        let byte = io.byte(key(field, aux | index), v);
        out |= u32::from(byte & 0x7f) << (7 * index);
        if byte & 0x80 == 0 {
            return Ok(out);
        }
    }
    Err(MzError::Corrupt)
}

/// Walk one literal item: from `cur` when encoding, onto `out` when decoding.
/// Returns the cells it covers.
#[inline]
#[expect(
    clippy::indexing_slicing,
    reason = "`blocks_len` never exceeds `BLOCKS_RECENT`, the array's length"
)]
fn item<I: Io>(io: &mut I, walk: &mut Walk, mode: u8, cur: &mut Cursor<'_>, out: &mut Vec<u8>) -> Result<u16, MzError> {
    let tag = io.byte(key(F_TAG, walk.prev_tag), if I::ENCODE { cur.next()? } else { 0 });
    walk.prev_tag = u32::from(tag);
    if !I::ENCODE {
        out.push(tag);
    }
    // The character: whether it stays in its predecessor's block, which block
    // if not, then its low seven bits.
    let cp = if I::ENCODE {
        decode_varint_u32(cur.src, &mut cur.at).ok().ok_or(MzError::Corrupt)?
    } else {
        0
    };
    let (block, low7) = (cp >> 7, (cp & 0x7f) as u8);
    let prev_block = walk.prev_cp >> 7;
    let same = io.nibble(
        key(F_SAME_BLOCK, walk.prev_same | block_class(prev_block) << 2),
        u8::from(block == prev_block),
    );
    if same > 1 {
        return Err(MzError::Corrupt);
    }
    let block = if same == 1 {
        prev_block
    } else {
        let recent = &walk.blocks[..usize::from(walk.blocks_len)];
        let position = if I::ENCODE {
            recent
                .iter()
                .position(|&b| b == block)
                .and_then(|p| u8::try_from(p).ok())
                .unwrap_or(BLOCK_MISS)
        } else {
            0
        };
        let position = io.nibble(key(F_BLOCK_MTF, block_class(prev_block)), position);
        if position == BLOCK_MISS {
            varint(io, F_BLOCK, 0, block)?
        } else {
            *recent.get(usize::from(position)).ok_or(MzError::Corrupt)?
        }
    };
    let low7 = io.byte(
        key(F_LOW7, block_class(block) << 8 | u32::from(same) << 7 | (walk.prev_cp & 0x7f)),
        low7,
    );
    if low7 > 0x7f || block > 0x10ffff >> 7 {
        return Err(MzError::Corrupt);
    }
    let cp = block << 7 | u32::from(low7);
    if !I::ENCODE {
        encode_varint_u32(out, cp);
    }
    // Move the block to the front of the recent blocks.
    if block != walk.blocks[0] {
        let end = walk.blocks[..usize::from(walk.blocks_len)]
            .iter()
            .position(|&b| b == block)
            .unwrap_or_else(|| {
                if usize::from(walk.blocks_len) < BLOCKS_RECENT {
                    walk.blocks_len += 1;
                }
                usize::from(walk.blocks_len) - 1
            });
        walk.blocks.copy_within(0..end, 1);
        walk.blocks[0] = block;
    }
    walk.prev_same = u32::from(same);
    walk.prev_cp = cp;
    // Colours.
    for (slot_index, flag) in [(0u32, HAS_FG), (1, HAS_BG)] {
        if tag & flag != 0 {
            color(io, walk, slot_index, mode, cur, out)?;
        }
    }
    // A run's length.
    if tag & RLE == 0 {
        return Ok(1);
    }
    let run = if I::ENCODE {
        decode_varint_u32(cur.src, &mut cur.at).ok().ok_or(MzError::Corrupt)?
    } else {
        0
    };
    let run = varint(io, F_RUN, run_aux(cp), run)?;
    if !I::ENCODE {
        encode_varint_u32(out, run);
    }
    match u16::try_from(run) {
        Ok(run) if run != 0 && usize::from(run) <= MAX_TERMINAL_COLUMNS => Ok(run),
        _ => Err(MzError::Corrupt),
    }
}

/// A run's context by the character it repeats, clear of the varint's three index bits:
/// its block's class, and blanks apart.
#[inline]
fn run_aux(cp: u32) -> u32 {
    block_class(cp >> 7) << 3 | u32::from(cp == u32::from(b' ')) << 5
}

/// An entry's left field and cell-count field. Programs that redraw whole rows and programs
/// that touch cells inside them differ in both, so the left field is coded by where the entry
/// before began, and the count by whether this one begins at column 0. A high byte's contexts
/// are even; a low byte's are odd and hold its high byte.
#[inline]
fn row_span<I: Io>(io: &mut I, walk: &mut Walk, left: u16, count: u16) -> (u16, u16) {
    let low_aux = |high: u8, split: bool| 1 | u32::from(high) << 1 | u32::from(split) << 9;
    let [high, low] = left.to_be_bytes();
    let high = io.byte(key(F_LEFT, walk.prev_left << 1), high);
    let low = io.byte(key(F_LEFT, low_aux(high, walk.prev_left == LEFT_ZERO)), low);
    let left = u16::from_be_bytes([high, low]);
    let at_zero = left & !(ROW_FLAG_LINKS | ROW_FLAG_GRAPHICS) == 0;
    walk.prev_left = if at_zero { LEFT_ZERO } else { LEFT_INSIDE };
    let [high, low] = count.to_be_bytes();
    let high = io.byte(key(F_COUNT, u32::from(at_zero) << 9), high);
    let low = io.byte(key(F_COUNT, low_aux(high, at_zero)), low);
    (left, u16::from_be_bytes([high, low]))
}

#[inline]
fn color<I: Io>(io: &mut I, walk: &mut Walk, slot_index: u32, mode: u8, cur: &mut Cursor<'_>, out: &mut Vec<u8>) -> Result<(), MzError> {
    let slot = walk.slots.get_mut(slot_index as usize).ok_or(MzError::Corrupt)?;
    let value: Color = if I::ENCODE {
        let first = cur.next()?;
        if mode == COLOR_MODE_LITERAL {
            RGB | u32::from(first) << 16 | u32::from(cur.next()?) << 8 | u32::from(cur.next()?)
        } else if first == COLOR_LITERAL_ESCAPE {
            RGB | u32::from(cur.next()?) << 16 | u32::from(cur.next()?) << 8 | u32::from(cur.next()?)
        } else {
            u32::from(first)
        }
    } else {
        0
    };
    let position = slot.position(value);
    let symbol = match position.and_then(|p| u8::try_from(p).ok()) {
        Some(p) => p,
        None if value & RGB != 0 => COLOR_MISS_RGB,
        None => COLOR_MISS_PALETTE,
    };
    let symbol = io.nibble(
        key(F_COLOR_MTF, slot_index | u32::from(mode) << 1 | u32::from(slot.prev_symbol) << 2),
        symbol,
    );
    slot.prev_symbol = symbol;
    let held = (symbol < slot.len).then(|| slot.recent.get(usize::from(symbol)).copied()).flatten();
    let (value, at) = match (held, symbol) {
        (Some(color), hit) => (color, Some(usize::from(hit))),
        (None, COLOR_MISS_PALETTE) => {
            let index = io.byte(key(F_PALETTE, slot_index), value.to_be_bytes()[3]);
            if mode == COLOR_MODE_LITERAL || index == COLOR_LITERAL_ESCAPE {
                return Err(MzError::Corrupt);
            }
            (u32::from(index), None)
        }
        (None, COLOR_MISS_RGB) => {
            let [_, red, green, blue] = value.to_be_bytes();
            let mut rgb = [0u8; 3];
            let mut prev_class = 0u32;
            for (((channel, &v), last), out) in (0u32..).zip(&[red, green, blue]).zip(slot.last_rgb).zip(&mut rgb) {
                let zz = io.byte(
                    key(F_DCOLOR, slot_index | channel << 1 | prev_class << 3),
                    zigzag8(v.wrapping_sub(last).cast_signed()),
                );
                prev_class = u32::from(zz).min(15);
                *out = last.wrapping_add(unzigzag8(zz).cast_unsigned());
            }
            slot.last_rgb = rgb;
            let [red, green, blue] = rgb;
            (u32::from_be_bytes([1, red, green, blue]), None)
        }
        _ => return Err(MzError::Corrupt),
    };
    slot.promote(value, at);
    if !I::ENCODE {
        let [_, red, green, blue] = value.to_be_bytes();
        if value & RGB == 0 {
            if mode == COLOR_MODE_LITERAL {
                return Err(MzError::Corrupt);
            }
            out.push(blue);
        } else {
            if mode != COLOR_MODE_LITERAL {
                out.push(COLOR_LITERAL_ESCAPE);
            }
            out.extend_from_slice(&[red, green, blue]);
        }
    }
    Ok(())
}

/// A copy the encoder found: `count` items from the frame's entry `back`
/// entries before this one, or from a held row, from source item `item`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Seg {
    Copy { kind: u8, back: u32, row: u16, item: u16, count: u16 },
}

/// Code a copy's segment and fields. `target_row` and `target_item` place
/// the target; the returned displacement is what a repeated copy reuses.
#[inline]
fn copy_fields<I: Io>(
    io: &mut I,
    walk: &mut Walk,
    target_row: u16,
    target_item: usize,
    planned: Option<(u8, u32, u16, u16, u16)>,
) -> Result<(Displacement, usize), MzError> {
    let (kind, back, row, item, count) = planned.unwrap_or((0, 0, 0, 0, 0));
    let item_offset = i32::from(item) - i32::try_from(target_item).ok().ok_or(MzError::Corrupt)?;
    let displacement = Displacement {
        kind,
        back,
        row_offset: if kind == SRC_FRAME { 0 } else { i32::from(row) - i32::from(target_row) },
        item_offset,
    };
    let repeat = I::ENCODE && walk.last_copy == Some(displacement);
    let seg_symbol = if repeat { SEG_REPCOPY } else { SEG_COPY };
    let seg = io.nibble(key(F_SEG, walk.prev_seg | u32::from(walk.last_copy.is_some()) << 2), seg_symbol);
    debug_assert!(!I::ENCODE || seg == seg_symbol);
    copy_after_seg(io, walk, seg, displacement, count)
}

/// The fields after a copy's segment symbol.
#[inline]
fn copy_after_seg<I: Io>(io: &mut I, walk: &mut Walk, seg: u8, planned: Displacement, count: u16) -> Result<(Displacement, usize), MzError> {
    let displacement = if seg == SEG_REPCOPY {
        walk.last_copy.ok_or(MzError::Corrupt)?
    } else {
        let kind = io.nibble(key(F_SRC_KIND, walk.prev_kind), planned.kind);
        walk.prev_kind = u32::from(kind);
        match kind {
            SRC_FRAME => {
                let back = varint(io, F_BACK, 0, planned.back)?;
                let item_offset = unzigzag(varint(io, F_SRC_ITEM, 0, zigzag(planned.item_offset))?);
                Displacement { kind, back, row_offset: 0, item_offset }
            }
            SRC_HISTORY | SRC_PREVIOUS => {
                let back = varint(io, F_SEQ, u32::from(kind == SRC_PREVIOUS) << 3, planned.back)?;
                let row_offset = unzigzag(varint(io, F_SRC_ROW, 0, zigzag(planned.row_offset))?);
                let item_offset = unzigzag(varint(io, F_SRC_ITEM, 8, zigzag(planned.item_offset))?);
                Displacement { kind, back, row_offset, item_offset }
            }
            _ => return Err(MzError::Corrupt),
        }
    };
    // Only the previous generation's snapshot is datagram 0.
    if displacement.back == 0 && displacement.kind != SRC_PREVIOUS {
        return Err(MzError::Corrupt);
    }
    let count = varint(
        io,
        F_ITEMS,
        u32::from(seg == SEG_REPCOPY) << 3,
        usize::from(count).saturating_sub(COPY_MIN_ITEMS).try_into().unwrap_or(0),
    )?;
    let count = (count as usize).checked_add(COPY_MIN_ITEMS).ok_or(MzError::Corrupt)?;
    walk.last_copy = Some(displacement);
    walk.prev_seg = u32::from(seg);
    Ok((displacement, count))
}

/// The frame's own entries, as items, for copies within it.
#[derive(Default)]
struct FrameRows {
    /// Per entry: start in the frame's bytes, first item offset, mode, and
    /// where its items start in `items`.
    entries: Vec<(usize, u16, u8, usize)>,
    items: Vec<MzItem>,
    /// Each item's hash, beside `items`, where the encoder keeps them.
    hashes: Vec<u64>,
}

impl FrameRows {
    fn clear(&mut self) {
        self.entries.clear();
        self.items.clear();
        self.hashes.clear();
    }

    /// Entry `back` entries before the newest pushed one, plus one: the entry
    /// a copy coded at entry `entries.len()` names.
    fn row<'a>(&'a self, bytes: &'a [u8], back: u32) -> Option<MzRow<'a>> {
        let index = self.entries.len().checked_sub(back as usize)?;
        let &(start, first, mode, items_from) = self.entries.get(index)?;
        // Hashes cover exactly the entries already available as copy sources.
        let items_to = self
            .entries
            .get(index + 1)
            .map_or(self.hashes.len(), |next| next.3);
        let items = self.items.get(items_from..items_to)?;
        let hashes = self.hashes.get(items_from..items_to).unwrap_or(&[]);
        let end = start + usize::from(items.last().map_or(first, |it| it.end));
        Some(MzRow { entry: bytes.get(start..end)?, first, items, mode, hashes })
    }
}

/// Reusable MZ encoder state.
#[derive(Default)]
// Field order preserves vector-load alignment when the frame metadata shrinks.
#[repr(C)]
pub struct MzEncoder {
    tables: Tables,
    coded: Vec<u32>,
    scratch: Vec<u8>,
    frame: FrameRows,
    hashes: Vec<u64>,
    /// `(entry, item, previous link plus one)`, so the frame's pair index
    /// reuses its storage and allocates nothing once warm.
    links: Vec<(u32, u16, u32)>,
    /// The chosen encoding's symbol trace, for the session fold.
    trace: Vec<u32>,
    /// The trace's symbols as the static model codes them, when an epoch coded the frame.
    static_coded: Vec<u32>,
    /// Per-entry prices for the selected encoding.
    row_costs: Vec<MzRowCost>,
    /// Where each entry's symbols end in the coded ranges.
    row_ends: Vec<usize>,
    /// The frame's item pairs by pair hash: the newest link of each hash's
    /// chain in `links`, plus one.
    pairs: std::collections::HashMap<u64, u32, BuildPair>,
    entry_items: Vec<MzItem>,
}

/// One row entry's forward entropy price, excluding packet framing and states.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MzRowCost {
    /// Target grid row named by this entry.
    pub row: u16,
    /// Original byte length of the row-layout entry.
    pub raw_bytes: usize,
    /// Units of 1/256 bit, summed over the selected encoding's symbols.
    pub bits: u64,
}

/// What one encode produced.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MzEncoded {
    /// Row-layout bytes the payload decodes to.
    pub rows_len: usize,
    /// The prior it names: 0 for the static model, else the session epoch.
    pub prior: u8,
    /// Whether any copy names a held row of an earlier datagram.
    pub history_copies: bool,
}

/// Metadata emitted while writing a trusted prepared frame, in this encoder's
/// existing scratch and source storage. Use it with those same row bytes.
#[derive(Clone, Copy, Debug)]
pub struct MzFrameMetadata {
    rows: u16,
}

impl MzEncoder {
    /// Write a prepared frame and retain its item boundaries for an MZ attempt.
    /// The row count must match the header; consume the token before writing
    /// another frame with this encoder.
    pub fn encode_prepared_frame_into<'a>(
        &mut self,
        out: &mut Vec<u8>,
        header: &crate::FrameHeader,
        rows: impl Iterator<Item = crate::PreparedRowRef<'a>>,
    ) -> MzFrameMetadata {
        let mut metadata = crate::encode::FrameItems::new(
            &mut self.frame.items,
            &mut self.entry_items,
            header.row_count,
        );
        crate::encode::encode_prepared_frame_with_metadata(out, header, rows, &mut metadata);
        MzFrameMetadata {
            rows: header.row_count,
        }
    }

    /// Code the row bytes just written by `encode_prepared_frame_into`, using
    /// their emitted boundaries rather than parsing trusted tags again.
    pub fn encode_prepared(
        &mut self,
        rows: &[u8],
        metadata: MzFrameMetadata,
        history: &impl MzMatches,
        session: Option<(u8, &SessionModel)>,
        declaration: Option<&MzEpochDeclaration>,
        out: &mut Vec<u8>,
    ) -> Option<MzEncoded> {
        self.encode_impl::<true>(rows, metadata.rows, history, session, declaration, out)
    }

    /// Parse pre-encoded `rows`, `row_count` row-layout entries, into `out` (appended):
    /// the prior byte, any declaration, then the stream. With `session`, the
    /// frame is walked against the session epoch, and its symbols are coded
    /// from the static model where they price smaller there. Copies come from
    /// the frame itself and from `history`. `None` when the rows do not parse.
    pub fn encode_rows(
        &mut self,
        rows: &[u8],
        row_count: u16,
        history: &impl MzMatches,
        session: Option<(u8, &SessionModel)>,
        declaration: Option<&MzEpochDeclaration>,
        out: &mut Vec<u8>,
    ) -> Option<MzEncoded> {
        self.encode_impl::<false>(rows, row_count, history, session, declaration, out)
    }

    fn encode_impl<const PREPARED: bool>(
        &mut self,
        rows: &[u8],
        row_count: u16,
        history: &impl MzMatches,
        session: Option<(u8, &SessionModel)>,
        declaration: Option<&MzEpochDeclaration>,
        out: &mut Vec<u8>,
    ) -> Option<MzEncoded> {
        let model = static_model();
        let Some((epoch, session)) = session else {
            let (history_copies, _) =
                self.walk::<PREPARED, _>(rows, row_count, history, model)?;
            open_payload(0, declaration, out);
            nibble::encode(&self.coded, stream_ways(rows.len()), &mut self.scratch, out);
            return Some(MzEncoded { rows_len: rows.len(), prior: 0, history_copies });
        };
        // Walked against the session epoch, then priced from the static model by its trace, which
        // records the ranges those symbols have there: the smaller goes out, walked and coded once.
        let layered = Layered { session, base: model };
        let (history_copies, session_bits) =
            self.walk::<PREPARED, _>(rows, row_count, history, &layered)?;
        let static_bits =
            nibble::price(model, &mut self.tables, &self.trace, &mut self.static_coded);
        let (prior, coded) = if static_bits < session_bits {
            let mut from = 0;
            for (cost, &to) in self.row_costs.iter_mut().zip(&self.row_ends) {
                cost.bits = nibble::ranges_cost(self.static_coded.get(from..to)?);
                from = to;
            }
            (0, &self.static_coded)
        } else {
            (epoch, &self.coded)
        };
        open_payload(prior, declaration, out);
        nibble::encode(coded, stream_ways(rows.len()), &mut self.scratch, out);
        Some(MzEncoded { rows_len: rows.len(), prior, history_copies })
    }

    /// The symbol trace of the last encode's chosen payload: what a session
    /// fold of its datagram applies.
    pub fn trace(&self) -> &[u32] {
        &self.trace
    }

    /// Entry prices for the last chosen payload, in entry order.
    pub fn row_costs(&self) -> &[MzRowCost] {
        &self.row_costs
    }

    /// Run the model over the frame, leaving its ranges, trace and row prices: whether it
    /// copied from history, and what its symbols cost.
    #[expect(
        clippy::too_many_lines,
        reason = "one frame walk keeps the coder, source index and emitted item storage in step"
    )]
    fn walk<const PREPARED: bool, P: Prior>(
        &mut self,
        rows: &[u8],
        row_count: u16,
        history: &impl MzMatches,
        prior: &P,
    ) -> Option<(bool, u64)> {
        self.tables.begin();
        self.coded.clear();
        self.row_costs.clear();
        self.row_ends.clear();
        self.trace.clear();
        if PREPARED {
            self.frame.entries.clear();
            self.frame.hashes.clear();
        } else {
            self.frame.clear();
        }
        self.pairs.clear();
        self.links.clear();
        let mut coder = Coder {
            prior,
            tables: &mut self.tables,
            coded: &mut self.coded,
            bits: 0,
        };
        let mut walk = Walk::new();
        let mut at = 0usize;
        let mut history_copies = false;
        for row_index in 0..row_count {
            let before_bits = coder.bits;
            let before_ranges = coder.coded.len();
            let start = at;
            let entry_rest = rows.get(start..)?;
            let (first, mode, items) = if PREPARED {
                let &[_, _, left_high, left_low, cells_high, cells_low, _, _] =
                    entry_rest.get(..ROW_PREFIX_BYTES)?
                else {
                    return None;
                };
                let left = u16::from_be_bytes([left_high, left_low]);
                let cells = u16::from_be_bytes([cells_high, cells_low]) & ROW_CELL_COUNT_MASK;
                let mut first = ROW_PREFIX_BYTES;
                if left & ROW_FLAG_LINKS != 0 {
                    let &[count_high, count_low] = entry_rest.get(first..first + 2)? else {
                        return None;
                    };
                    first += LINK_TABLE_COUNT_BYTES
                        + usize::from(u16::from_be_bytes([count_high, count_low]))
                            * LINK_SPAN_BYTES;
                }
                let mode = *entry_rest.get(first)?;
                let first = u16::try_from(first + 1).ok()?;
                let items = if row_index + 1 == row_count {
                    self.entry_items.as_slice()
                } else {
                    let from = self.frame.hashes.len();
                    let rest = self.frame.items.get(from..)?;
                    let count = rest.iter().position(|item| item.cells == cells)? + 1;
                    rest.get(..count)?
                };
                (first, mode, items)
            } else {
                let (first, mode) = entry_items(entry_rest, &mut self.entry_items)?;
                (first, mode, self.entry_items.as_slice())
            };
            let mut len = usize::from(items.last().map_or(first, |it| it.end));
            let &[_, _, left_high, left_low, ..] = rows.get(start..start + ROW_PREFIX_BYTES)?
            else {
                return None;
            };
            let left_field = u16::from_be_bytes([left_high, left_low]);
            if left_field & ROW_FLAG_GRAPHICS != 0 {
                let length = rows.get(start + len..start + len + GRAPHICS_LENGTH_BYTES)?;
                let length = u32::from_be_bytes(length.try_into().ok()?) as usize;
                if length == 0 || length > MAX_GRAPHICS_SECTION_BYTES {
                    return None;
                }
                len += GRAPHICS_LENGTH_BYTES + length;
            }
            let entry = rows.get(start..start + len)?;
            // Hashes of this entry's items, and the plan of its segments.
            self.hashes.clear();
            let unhashed = MzRow {
                entry,
                first,
                items,
                mode,
                hashes: &[],
            };
            for index in 0..items.len() {
                self.hashes.push(item_hash(unhashed.item_bytes(index)?));
            }
            let entry_row = MzRow {
                entry,
                first,
                items,
                mode,
                hashes: &self.hashes,
            };
            let &[row_high, row_low, ..] = entry else {
                return None;
            };
            let target_row = u16::from_be_bytes([row_high, row_low]);
            let mut io = EncodeIo { coder: &mut coder, trace: Some(&mut self.trace) };
            let sources = FrameSources {
                pairs: &self.pairs,
                links: &self.links,
                frame: &self.frame,
                rows,
            };
            history_copies |= encode_entry(
                &mut io,
                &mut walk,
                &entry_row,
                &self.hashes,
                target_row,
                &sources,
                history,
            )?;
            coder.price_since(before_ranges);
            self.row_costs.push(MzRowCost {
                row: target_row,
                raw_bytes: len,
                bits: coder.bits - before_bits,
            });
            self.row_ends.push(coder.coded.len());
            at = start + len;
            // The last entry has no later target to index it for.
            if row_index + 1 == row_count {
                break;
            }
            // This entry becomes a source for the rest of the frame.
            let index = u32::try_from(self.frame.entries.len()).ok()?;
            self.frame
                .entries
                .push((start, first, mode, self.frame.hashes.len()));
            if !PREPARED {
                self.frame.items.extend_from_slice(&self.entry_items);
            }
            self.frame.hashes.extend_from_slice(&self.hashes);
            for (pair, window) in (0u16..).zip(self.hashes.windows(2)) {
                let &[first_hash, second_hash] = window else {
                    break;
                };
                let head = self.pairs.entry(pair_hash(first_hash, second_hash)).or_insert(0);
                self.links.push((index, pair, *head));
                *head = u32::try_from(self.links.len()).ok()?;
            }
        }
        if at != rows.len() {
            return None;
        }
        Some((history_copies, coder.bits))
    }

}

/// What a payload opens with: its prior byte, and the declaration it carries.
fn open_payload(prior_id: u8, declaration: Option<&MzEpochDeclaration>, out: &mut Vec<u8>) {
    match declaration {
        Some(declaration) => {
            out.push(prior_id | DECLARATION);
            declaration.write(out);
        }
        None => out.push(prior_id),
    }
}

/// Keep the longest run of items from `from` in `source` that equals the
/// target's from `index`, at least `COPY_MIN_ITEMS` long: extended by item
/// hash, then the run's bytes compared once.
#[inline]
fn consider(best: &mut Option<(Seg, usize)>, target: &MzRow<'_>, index: usize, seg: Seg, source: &MzRow<'_>, from: usize) {
    if source.mode != target.mode {
        return;
    }
    let (Some(source_hashes), Some(target_hashes)) = (source.hashes.get(from..), target.hashes.get(index..)) else {
        return;
    };
    // Ties keep the first source. A tail no longer than that source, or
    // differing at its next item, cannot improve the chosen run.
    if let Some((_, best_len)) = *best
        && (source_hashes.len().min(target_hashes.len()) <= best_len
            || source_hashes.get(best_len) != target_hashes.get(best_len))
    {
        return;
    }
    // Equal hashes still require the full prefix and byte comparison below.
    let mut len = source_hashes
        .iter()
        .zip(target_hashes)
        .take_while(|(a, b)| a == b)
        .count();
    // A hash collision shortens the run to where the bytes agree.
    while len >= COPY_MIN_ITEMS {
        match (source.span(from, len), target.span(index, len)) {
            (Some((a, _)), Some((b, _))) if a == b => break,
            _ => len -= 1,
        }
    }
    if len >= COPY_MIN_ITEMS
        && best.is_none_or(|(_, best_len)| len > best_len)
        && let Ok(count) = u16::try_from(len)
    {
        let Seg::Copy { kind, back, row, item, .. } = seg;
        *best = Some((Seg::Copy { kind, back, row, item, count }, len));
    }
}

/// The frame's own entries, for copies within it.
struct FrameSources<'a> {
    pairs: &'a std::collections::HashMap<u64, u32, BuildPair>,
    links: &'a [(u32, u16, u32)],
    frame: &'a FrameRows,
    rows: &'a [u8],
}

/// The longest copy of items from `index` the frame or the history holds.
fn best_copy(
    target: &MzRow<'_>,
    hashes: &[u64],
    index: usize,
    sources: &FrameSources<'_>,
    history: &impl MzMatches,
) -> Option<(Seg, usize)> {
    let (Some(&first), Some(&second)) = (hashes.get(index), hashes.get(index + 1)) else {
        return None;
    };
    let mut best = None;
    let pair = pair_hash(first, second);
    let entry_index = u32::try_from(sources.frame.entries.len()).ok()?;
    let mut link = sources.pairs.get(&pair).copied().unwrap_or(0);
    for _ in 0..8 {
        let Some(&(entry, item, previous)) = link.checked_sub(1).and_then(|at| sources.links.get(at as usize)) else {
            break;
        };
        let back = entry_index - entry;
        if let Some(source) = sources.frame.row(sources.rows, back) {
            consider(&mut best, target, index, Seg::Copy { kind: SRC_FRAME, back, row: 0, item, count: 0 }, &source, usize::from(item));
        }
        // No source can beat a verified copy of the entire remaining row.
        if best.is_some_and(|(_, len)| len == target.items.len() - index) {
            return best;
        }
        link = previous;
    }
    let mut visited = 0;
    history.candidates(pair, |candidate, source| {
        visited += 1;
        let kind = if candidate.previous { SRC_PREVIOUS } else { SRC_HISTORY };
        consider(
            &mut best,
            target,
            index,
            Seg::Copy { kind, back: candidate.back, row: candidate.row, item: candidate.item, count: 0 },
            &source,
            usize::from(candidate.item),
        );
        visited < 8 && best.is_none_or(|(_, len)| len != target.items.len() - index)
    });
    best
}

/// Code one entry, deciding each copy as it goes: at each item, the longest
/// copy from the frame or the history, taken exactly when its fields cost
/// less than its items as literals on the tables as they stand. Returns
/// whether it copied from history.
fn encode_entry<P: Prior>(
    io: &mut EncodeIo<'_, '_, P>,
    walk: &mut Walk,
    target: &MzRow<'_>,
    hashes: &[u64],
    row: u16,
    sources: &FrameSources<'_>,
    history: &impl MzMatches,
) -> Option<bool> {
    let entry = target.entry;
    let &[_, _, left_high, left_low, count_high, count_low, _, _, ..] = entry else {
        return None;
    };
    let expected = walk.prev_row.wrapping_add(1);
    varint(io, F_ROW, 0, zigzag(i32::from(row.wrapping_sub(expected).cast_signed()))).ok()?;
    walk.prev_row = row;
    let left_field = u16::from_be_bytes([left_high, left_low]);
    row_span(io, walk, left_field, u16::from_be_bytes([count_high, count_low]));
    let at = ROW_PREFIX_BYTES;
    if left_field & ROW_FLAG_LINKS != 0 {
        let &[spans_high, spans_low] = entry.get(at..at + LINK_TABLE_COUNT_BYTES)? else {
            return None;
        };
        let spans = usize::from(u16::from_be_bytes([spans_high, spans_low]));
        for (index, &byte) in entry.get(at..at + LINK_TABLE_COUNT_BYTES + spans * LINK_SPAN_BYTES)?.iter().enumerate() {
            io.byte(key(F_LINK, link_aux(index)), byte);
        }
    }
    let mode = io.byte(key(F_MODE, walk.prev_mode), target.mode);
    walk.prev_mode = u32::from(mode);
    walk.prev_seg = SEG_START;
    let mut copied_history = false;
    let mut index = 0usize;
    let mut sink = Vec::new();
    while index < target.items.len() {
        if let Some((Seg::Copy { kind, back, row: source_row, item: source_item, count }, len)) =
            best_copy(target, hashes, index, sources, history)
        {
            let fields = Some((kind, back, source_row, source_item, count));
            let mut estimate = EstimateIo { coder: &mut *io.coder, bits: 0 };
            let mut trial = *walk;
            let copy_bits = copy_fields(&mut estimate, &mut trial, row, index, fields).ok().map(|_| estimate.bits);
            let literal_bits = target.span(index, len).and_then(|(bytes, _)| {
                let mut literal = EstimateIo { coder: &mut *io.coder, bits: 0 };
                let mut lit_walk = *walk;
                let mut cur = Cursor { src: bytes, at: 0 };
                // The entry parser validated every item. Once the literal
                // price exceeds the copy's, the remaining nonnegative costs
                // cannot affect this decision or its unchanged walk.
                for _ in 0..len {
                    literal.nibble(key(F_SEG, lit_walk.prev_seg | u32::from(lit_walk.last_copy.is_some()) << 2), SEG_ITEM);
                    lit_walk.prev_seg = u32::from(SEG_ITEM);
                    item(&mut literal, &mut lit_walk, mode, &mut cur, &mut sink).ok()?;
                    if copy_bits.is_some_and(|bits| literal.bits > bits) {
                        break;
                    }
                }
                Some(literal.bits)
            });
            if let (Some(copy_bits), Some(literal_bits)) = (copy_bits, literal_bits)
                && copy_bits < literal_bits
            {
                copy_fields(io, walk, row, index, fields).ok()?;
                copied_history |= kind != SRC_FRAME;
                index += len;
                continue;
            }
        }
        io.nibble(key(F_SEG, walk.prev_seg | u32::from(walk.last_copy.is_some()) << 2), SEG_ITEM);
        walk.prev_seg = u32::from(SEG_ITEM);
        let bytes = target.item_bytes(index)?;
        let mut cur = Cursor { src: bytes, at: 0 };
        item(io, walk, mode, &mut cur, &mut sink).ok()?;
        index += 1;
    }
    let end = usize::from(target.items.last().map_or(target.first, |it| it.end));
    for (index, &byte) in entry.get(end..)?.iter().enumerate() {
        io.byte(key(F_GRAPHICS, graphics_aux(index)), byte);
    }
    Some(copied_history)
}

/// The context of byte `index` of a graphics section, its length included:
/// each length byte its own, then the section's bytes.
#[inline]
#[expect(
    clippy::cast_possible_truncation,
    reason = "the context is at most `GRAPHICS_LENGTH_BYTES`"
)]
fn graphics_aux(index: usize) -> u32 {
    index.min(GRAPHICS_LENGTH_BYTES) as u32
}

/// The context of byte `index` of a link table, its count included: its
/// offset within a span.
#[inline]
#[expect(
    clippy::cast_possible_truncation,
    reason = "the context is below `LINK_TABLE_COUNT_BYTES + LINK_SPAN_BYTES`"
)]
fn link_aux(index: usize) -> u32 {
    if index < LINK_TABLE_COUNT_BYTES {
        index as u32
    } else {
        (LINK_TABLE_COUNT_BYTES + (index - LINK_TABLE_COUNT_BYTES) % LINK_SPAN_BYTES) as u32
    }
}

/// Reusable MZ decoder state.
#[derive(Default)]
pub struct MzDecoder {
    tables: Tables,
    frame: FrameRows,
    /// The last decode's symbol trace, for the session fold.
    trace: Vec<u32>,
    /// The epoch declaration the last decoded payload carried.
    declaration: Option<MzEpochDeclaration>,
}

impl MzDecoder {
    /// The symbol trace of the last successful decode.
    pub fn trace(&self) -> &[u32] {
        &self.trace
    }

    /// The epoch declaration the last decoded payload carried.
    pub fn declaration(&self) -> Option<MzEpochDeclaration> {
        self.declaration
    }

    /// A payload's prior and declaration, without decoding it.
    pub fn peek(payload: &[u8]) -> Result<(u8, Option<MzEpochDeclaration>), MzError> {
        let (&prior, rest) = payload.split_first().ok_or(MzError::Corrupt)?;
        if prior & DECLARATION == 0 {
            return Ok((prior, None));
        }
        let declaration = MzEpochDeclaration::read(rest).ok_or(MzError::Corrupt)?;
        Ok((prior & !DECLARATION, Some(declaration)))
    }

    /// Decode an MZ payload of `row_count` entries into `out` (cleared first),
    /// which must come to exactly `rows_len` row-layout bytes. Copies and the
    /// prior resolve through `sources`. The output is not validated: the
    /// caller's row validator reads it as it reads any frame.
    pub fn decode(
        &mut self,
        payload: &[u8],
        row_count: u16,
        rows_len: usize,
        sources: &impl MzSources,
        out: &mut Vec<u8>,
    ) -> Result<(), MzError> {
        out.clear();
        out.reserve(rows_len);
        self.trace.clear();
        let (prior_id, declaration) = Self::peek(payload)?;
        self.declaration = declaration;
        let stream = payload
            .get(1 + declaration.map_or(0, |_| MzEpochDeclaration::BYTES)..)
            .ok_or(MzError::Corrupt)?;
        let model = static_model();
        if prior_id == 0 {
            self.decode_with(model, stream, row_count, rows_len, sources, out)
        } else {
            let session = sources.epoch(prior_id).ok_or(MzError::Unresolved)?;
            let layered = Layered { session, base: model };
            self.decode_with(&layered, stream, row_count, rows_len, sources, out)
        }
    }

    fn decode_with<P: Prior>(
        &mut self,
        prior: &P,
        stream: &[u8],
        row_count: u16,
        rows_len: usize,
        sources: &impl MzSources,
        out: &mut Vec<u8>,
    ) -> Result<(), MzError> {
        let mut decoder = Decoder::new(prior, &mut self.tables, stream, stream_ways(rows_len))
            .ok_or(MzError::Corrupt)?;
        let mut io = DecodeIo {
            decoder: &mut decoder,
            trace: Some(&mut self.trace),
        };
        let mut walk = Walk::new();
        self.frame.clear();
        let mut cur = Cursor { src: &[], at: 0 };
        for _ in 0..row_count {
            decode_entry(&mut io, &mut walk, &mut self.frame, sources, rows_len, &mut cur, out)?;
            if out.len() > rows_len {
                return Err(MzError::Corrupt);
            }
        }
        if out.len() != rows_len || !io.decoder.finish() {
            return Err(MzError::Corrupt);
        }
        Ok(())
    }
}

struct CopySpan<'a> {
    bytes: std::ops::Range<usize>,
    items: &'a [MzItem],
    before: u16,
    cells: u16,
}

/// Validate a copy's source span before appending its bytes or metadata.
#[inline]
fn copy_span<'a>(
    source: &MzRow<'a>,
    mode: u8,
    from: usize,
    count: usize,
) -> Result<CopySpan<'a>, MzError> {
    if source.mode != mode {
        return Err(MzError::Corrupt);
    }
    let last = source.items.get(from + count - 1).ok_or(MzError::Corrupt)?;
    let start = source.item_start(from);
    let before = source.cells_before(from);
    if start > usize::from(last.end) {
        return Err(MzError::Corrupt);
    }
    let items = source
        .items
        .get(from..from + count)
        .ok_or(MzError::Corrupt)?;
    Ok(CopySpan {
        bytes: start..usize::from(last.end),
        items,
        before,
        cells: last.cells - before,
    })
}

#[inline]
fn rebase_item(item: MzItem, bytes: i32, cells: i32) -> Result<MzItem, MzError> {
    Ok(MzItem {
        end: u16::try_from(i32::from(item.end) + bytes)
            .ok()
            .ok_or(MzError::Corrupt)?,
        cells: u16::try_from(i32::from(item.cells) + cells)
            .ok()
            .ok_or(MzError::Corrupt)?,
    })
}

/// Copy expansion does not use the coding prior, so both priors share it.
#[inline(never)]
#[expect(
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    clippy::indexing_slicing,
    reason = "validated source spans precede vector growth; displacements are differences of bounded 16-bit positions"
)]
fn append_copy(
    frame: &mut FrameRows,
    sources: &impl MzSources,
    out: &mut Vec<u8>,
    row: u16,
    start: usize,
    items_from: usize,
    covered: usize,
    mode: u8,
    displacement: Displacement,
    count: usize,
) -> Result<u16, MzError> {
    let item_index = frame.items.len() - items_from;
    let entry_index = frame.entries.len();
    let source_item = item_index
        .checked_add_signed(displacement.item_offset as isize)
        .ok_or(MzError::Corrupt)?;
    let at = out.len() - start;
    let cells = if displacement.kind == SRC_FRAME {
        let index = entry_index
            .checked_sub(displacement.back as usize)
            .ok_or(MzError::Corrupt)?;
        let &(source_start, source_first, source_mode, source_items_from) =
            frame.entries.get(index).ok_or(MzError::Corrupt)?;
        let source_items_to = frame
            .entries
            .get(index + 1)
            .map_or(items_from, |next| next.3);
        let items = frame
            .items
            .get(source_items_from..source_items_to)
            .ok_or(MzError::Corrupt)?;
        let source = MzRow {
            entry: out.get(source_start..).ok_or(MzError::Corrupt)?,
            first: source_first,
            items,
            mode: source_mode,
            hashes: &[],
        };
        let CopySpan {
            bytes,
            before,
            cells,
            ..
        } = copy_span(&source, mode, source_item, count)?;
        let byte_delta = at as i32 - bytes.start as i32;
        let cell_delta = covered as i32 - i32::from(before);
        out.extend_from_within(source_start + bytes.start..source_start + bytes.end);
        // Indices name an earlier entry. Copy each item before a
        // push can grow the vector and invalidate its storage.
        let from = source_items_from + source_item;
        for index in from..from + count {
            let item = frame.items[index];
            frame.items.push(rebase_item(item, byte_delta, cell_delta)?);
        }
        cells
    } else {
        let source_row = u16::try_from(i32::from(row) + displacement.row_offset)
            .ok()
            .ok_or(MzError::Corrupt)?;
        let source = sources.row(
            displacement.kind == SRC_PREVIOUS,
            displacement.back,
            source_row,
        )?;
        let span = copy_span(&source, mode, source_item, count)?;
        let byte_delta = at as i32 - span.bytes.start as i32;
        let cell_delta = covered as i32 - i32::from(span.before);
        out.extend_from_slice(source.entry.get(span.bytes).ok_or(MzError::Corrupt)?);
        for &item in span.items {
            frame.items.push(rebase_item(item, byte_delta, cell_delta)?);
        }
        span.cells
    };
    Ok(cells)
}

fn decode_entry<P: Prior>(
    io: &mut DecodeIo<'_, '_, '_, P>,
    walk: &mut Walk,
    frame: &mut FrameRows,
    sources: &impl MzSources,
    rows_len: usize,
    cur: &mut Cursor<'_>,
    out: &mut Vec<u8>,
) -> Result<(), MzError> {
    let start = out.len();
    let expected = walk.prev_row.wrapping_add(1);
    let Ok(delta) = i16::try_from(unzigzag(varint(io, F_ROW, 0, 0)?)) else {
        return Err(MzError::Corrupt);
    };
    let row = expected.wrapping_add(delta.cast_unsigned());
    walk.prev_row = row;
    out.extend_from_slice(&row.to_be_bytes());
    let (left_field, count_field) = row_span(io, walk, 0, 0);
    out.extend_from_slice(&left_field.to_be_bytes());
    out.extend_from_slice(&count_field.to_be_bytes());
    out.extend_from_slice(&[0, 0]);
    let cells = usize::from(count_field & ROW_CELL_COUNT_MASK);
    if cells == 0 || cells > MAX_TERMINAL_COLUMNS {
        return Err(MzError::Corrupt);
    }
    let body_start = out.len();
    if left_field & ROW_FLAG_LINKS != 0 {
        let high = io.byte(key(F_LINK, link_aux(0)), 0);
        let low = io.byte(key(F_LINK, link_aux(1)), 0);
        out.extend_from_slice(&[high, low]);
        let spans = usize::from(u16::from_be_bytes([high, low]));
        if spans > cells {
            return Err(MzError::Corrupt);
        }
        for index in LINK_TABLE_COUNT_BYTES..LINK_TABLE_COUNT_BYTES + spans * LINK_SPAN_BYTES {
            out.push(io.byte(key(F_LINK, link_aux(index)), 0));
        }
    }
    let mode = io.byte(key(F_MODE, walk.prev_mode), 0);
    walk.prev_mode = u32::from(mode);
    if mode > COLOR_MODE_LITERAL {
        return Err(MzError::Corrupt);
    }
    out.push(mode);
    let first = u16::try_from(out.len() - start).ok().ok_or(MzError::Corrupt)?;
    let items_from = frame.items.len();
    walk.prev_seg = SEG_START;
    let mut covered = 0usize;
    while covered < cells {
        if out.len() > rows_len {
            return Err(MzError::Corrupt);
        }
        let seg = io.nibble(key(F_SEG, walk.prev_seg | u32::from(walk.last_copy.is_some()) << 2), 0);
        match seg {
            SEG_ITEM => {
                walk.prev_seg = u32::from(SEG_ITEM);
                covered += usize::from(item(io, walk, mode, cur, out)?);
                frame.items.push(MzItem {
                    end: u16::try_from(out.len() - start).ok().ok_or(MzError::Corrupt)?,
                    cells: u16::try_from(covered).ok().ok_or(MzError::Corrupt)?,
                });
            }
            SEG_COPY | SEG_REPCOPY => {
                let (displacement, count) = copy_after_seg(io, walk, seg, Displacement::NONE, 0)?;
                covered += usize::from(append_copy(
                    frame, sources, out, row, start, items_from, covered, mode, displacement, count,
                )?);
            }
            _ => return Err(MzError::Corrupt),
        }
    }
    if covered != cells {
        return Err(MzError::Corrupt);
    }
    let body_len = u16::try_from(out.len() - body_start).ok().ok_or(MzError::Corrupt)?;
    out.get_mut(start + 6..start + 8).ok_or(MzError::Corrupt)?.copy_from_slice(&body_len.to_be_bytes());
    frame.entries.push((start, first, mode, items_from));
    if left_field & ROW_FLAG_GRAPHICS != 0 {
        let mut length = [0u8; GRAPHICS_LENGTH_BYTES];
        for (index, byte) in length.iter_mut().enumerate() {
            *byte = io.byte(key(F_GRAPHICS, graphics_aux(index)), 0);
        }
        out.extend_from_slice(&length);
        let length = u32::from_be_bytes(length) as usize;
        if length == 0 || length > MAX_GRAPHICS_SECTION_BYTES || out.len() + length > rows_len {
            return Err(MzError::Corrupt);
        }
        for _ in 0..length {
            out.push(io.byte(key(F_GRAPHICS, graphics_aux(GRAPHICS_LENGTH_BYTES)), 0));
        }
    }
    Ok(())
}

/// Append the full-row entry for `cells` at row `row`: the bytes a reference
/// to the complete row writes, exactly as the row layout writes it.
#[expect(
    clippy::indexing_slicing,
    clippy::cast_possible_truncation,
    reason = "the length slot was just written, and a row's cells fit the layout's \
              16-bit body length, as every row encoder relies on"
)]
pub fn encode_full_row_entry(out: &mut Vec<u8>, row: u16, cells: &[crate::CellRepr]) {
    out.extend_from_slice(&row.to_be_bytes());
    out.extend_from_slice(&crate::row_left_field(0, cells).to_be_bytes());
    out.extend_from_slice(&crate::row_cell_count_field(cells).to_be_bytes());
    let count_at = out.len();
    out.extend_from_slice(&[0, 0]);
    let body_start = out.len();
    crate::encode_cells(out, cells);
    let body_len = (out.len() - body_start) as u16;
    out[count_at..count_at + 2].copy_from_slice(&body_len.to_be_bytes());
}

/// The size [`encode_full_row_entry`] writes for `cells`.
pub fn full_row_entry_bytes(cells: &[crate::CellRepr]) -> usize {
    ROW_PREFIX_BYTES + crate::encoded_cells_size(cells)
}

/// These are the domains before key masking, including values read before a
/// corrupt stream is rejected. A failed mode, segment, source kind, same-block
/// bit or colour symbol returns before it can become the next context. Every
/// decode starts a new Walk. The test-only assertion in key also checks the
/// actual walk during malformed-stream decoding.
#[cfg(test)]
#[test]
fn context_domains_fit_ten_bits() {
    let check = |field, aux| {
        assert!(aux < 1024);
        let _ = key(field, aux);
    };
    for high in 0..=255 {
        for split in [0, 1 << 9] {
            check(F_LEFT, 1 | high << 1 | split);
            check(F_COUNT, 1 | high << 1 | split);
        }
        check(F_TAG, high);
    }
    for left in [LEFT_NONE, LEFT_ZERO, LEFT_INSIDE] {
        check(F_LEFT, left << 1);
    }
    check(F_COUNT, 1 << 9);
    check(F_TAG, Walk::new().prev_tag);
    check(F_MODE, Walk::new().prev_mode);
    for class in 0..4 {
        for same in 0..=2 {
            check(F_SAME_BLOCK, same | class << 2);
        }
        check(F_BLOCK_MTF, class);
        for same in 0..=1 {
            for low in 0..128 {
                check(F_LOW7, class << 8 | same << 7 | low);
            }
        }
    }
    for slot in 0..2 {
        check(F_PALETTE, slot);
        for mode in 0..=1 {
            for previous in 0..=u32::from(COLOR_MISS_RGB) + 1 {
                check(F_COLOR_MTF, slot | mode << 1 | previous << 2);
            }
        }
        for channel in 0..3 {
            for previous in 0..16 {
                check(F_DCOLOR, slot | channel << 1 | previous << 3);
            }
        }
    }
    for previous in 0..=3 {
        for copy in 0..=1 {
            check(F_SEG, previous | copy << 2);
        }
    }
    for kind in 0..=2 {
        check(F_SRC_KIND, kind);
    }
    for field in [
        F_ROW, F_BACK, F_SEQ, F_SRC_ROW, F_SRC_ITEM, F_ITEMS, F_BLOCK,
    ] {
        for aux in [0, 8] {
            for index in 0..5 {
                check(field, aux | index);
            }
        }
    }
    for cp in [0x20, 0x41, 0x2500, 0x4e00, 0x10ffff] {
        for index in 0..5 {
            check(F_RUN, run_aux(cp) | index);
        }
    }
    for index in 0..LINK_TABLE_COUNT_BYTES + LINK_SPAN_BYTES * u16::MAX as usize {
        check(F_LINK, link_aux(index));
    }
    for index in [0, 1, 2, 3, 4, MAX_GRAPHICS_SECTION_BYTES, usize::MAX] {
        check(F_GRAPHICS, graphics_aux(index));
    }
}

#[cfg(test)]
impl MzDecoder {
    pub(super) fn copy_storage(&self) -> (usize, usize, usize) {
        (
            0,
            self.frame.items.capacity() * size_of::<MzItem>(),
            size_of::<FrameRows>(),
        )
    }
}

#[cfg(test)]
pub(super) fn copy_profile_payload(
    kind: u8,
    back: u32,
    source_item: u16,
    count: u16,
    cells: u16,
    mode: u8,
) -> Vec<u8> {
    let mut tables = Tables::default();
    tables.begin();
    let mut coded = Vec::new();
    let mut coder = Coder {
        prior: static_model(),
        tables: &mut tables,
        coded: &mut coded,
        bits: 0,
    };
    let mut io = EncodeIo {
        coder: &mut coder,
        trace: None,
    };
    let mut walk = Walk::new();
    varint(&mut io, F_ROW, 0, 0).expect("row");
    io.byte(key(F_LEFT, 0), 0);
    io.byte(key(F_LEFT, 1), 0);
    let [high, low] = cells.to_be_bytes();
    io.byte(key(F_COUNT, 0), high);
    io.byte(key(F_COUNT, 1 | u32::from(high) << 1), low);
    io.byte(key(F_MODE, walk.prev_mode), mode);
    copy_fields(
        &mut io,
        &mut walk,
        0,
        0,
        Some((kind, back, 7, source_item, count)),
    )
    .expect("copy");
    let mut out = vec![0];
    nibble::encode(&coded, 2, &mut Vec::new(), &mut out);
    out
}

#[cfg(test)]
#[path = "prepared_tests.rs"]
mod prepared_tests;
