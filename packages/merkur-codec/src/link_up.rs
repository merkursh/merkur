//! The other direction: what the browser sends as datagrams of one lane, a display
//! acknowledgement or a run of input, in the same symbols and by the same rule.
//!
//! Every datagram is told against one the daemon said it opened. The daemon's word is in the
//! display header (`UPLINK`): one past the newest counter of this lane it opened, moved on once
//! that is [`RESTATE`] further. No two counters it names share a block of that many, so a
//! datagram names its reference by how many blocks back it is. What a datagram leaves for a later
//! one is the last acknowledgement and where the last input ended, whichever of the two it
//! carried itself, and how fast each moves, so any datagram may be the reference. The daemon
//! holds as many as the replay window can ask for, as the browser does.
//!
//! An acknowledgement expects everything since its reference to have arrived, and names the
//! sequences for which that is wrong. How far a sequence moved is told against the rate it had.
//! A run sends its records' bytes, and which of them were modelled, as they are: its length
//! follows from how many records it has and how long they are, never from what they say.

use super::{HELD, Io, LinkError, RANS_L, REACH, Read, Write, push_level, push_stream, raw_bytes};
use super::{
    UP_BASE, UP_COUNT, UP_DISTANCE, UP_FLAGS, UP_GAP, UP_GENERATION, UP_GEOMETRY, UP_GRANT,
    UP_KIND, UP_LENGTH, UP_MASK, UP_REFUSALS, UP_SEQ,
};

/// How far the newest opened counter moves before the daemon states it again. It stays well
/// inside both [`REACH`] and the distance a short counter allows.
pub const RESTATE: u64 = 32;

const KIND_ACK: u8 = 0;
const KIND_RUN: u8 = 1;
/// A run whose records follow the stream as they are.
const KIND_RUN_TAIL: u8 = 2;

/// The most record bytes sent as symbols of the stream.
const CODED_RECORD_BYTES: usize = 48;
/// The least a run takes. One key is less by which kind it is: all of them take this.
pub const LEAST_RUN_BYTES: usize = 7;
/// More differences than this and the mask goes as it is.
const MASK_FLIPS: u32 = 14;
const MASK_RAW: u8 = 15;

/// An input run's flag for the geometry that follows its flags byte.
const RUN_GEOMETRY: u8 = 0x04;
const RUN_HEADER_BYTES: usize = 6;

/// A display acknowledgement. Bit `n` of a mask is the sequence `largest_seq - n`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Ack {
    pub generation: u32,
    pub largest_seq: u32,
    pub received: u128,
    pub recovered: u128,
    pub grant: u32,
    pub mz_refusals: u32,
}

/// What a later datagram may be told against.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Head {
    ack: Ack,
    /// The input sequence after the last run's.
    next_input: u32,
    /// How each of the two moves.
    pace: [Pace; 2],
}

const ACKS: usize = 0;
const RUNS: usize = 1;

/// How a sequence moves with the counter.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Pace {
    /// The datagram that last said where the sequence is.
    at: u64,
    /// Sixteenths of a sequence for each datagram.
    rate: u32,
}

impl Pace {
    /// At most two sequences a datagram, over as far as a sender reaches back a few times.
    const MOST: u32 = 32;
    const REACH: u64 = 4 * REACH;

    fn since(self, counter: u64) -> u32 {
        counter.saturating_sub(self.at).min(Self::REACH) as u32
    }

    /// How far the sequence is expected to have moved.
    fn ahead(self, counter: u64) -> u32 {
        (self.rate * self.since(counter) + 8) / 16
    }

    /// The sequence moved `by`, as this datagram says.
    fn moved(self, counter: u64, by: u32) -> Self {
        let rate = match self.since(counter) {
            // Too close to tell.
            0..8 => self.rate,
            since => (by.min(4 * REACH as u32) * 16 / since).min(Self::MOST),
        };
        Self { at: counter, rate }
    }
}

impl Head {
    fn after_ack(mut self, counter: u64, ack: Ack) -> Self {
        let by = if ack.generation == self.ack.generation {
            ack.largest_seq.saturating_sub(self.ack.largest_seq)
        } else {
            0
        };
        self.pace[ACKS] = self.pace[ACKS].moved(counter, by);
        self.ack = ack;
        self
    }

    fn after_run(mut self, counter: u64, next_input: u32) -> Self {
        self.pace[RUNS] =
            self.pace[RUNS].moved(counter, next_input.saturating_sub(self.next_input));
        self.next_input = next_input;
        self
    }

    /// What an acknowledgement leaves that says everything itself.
    fn whole(counter: u64, ack: Ack) -> Self {
        Self::default().after_ack(counter, ack)
    }
}

/// `UP_DISTANCE` of a datagram told against nothing.
const NO_REFERENCE: u8 = 15;

/// The block a counter is in: what names it among those the daemon stated.
const fn block(counter: u64) -> u64 {
    counter / RESTATE
}

#[derive(Clone, Copy)]
struct Held {
    counter: u64,
    head: Head,
}

/// `mask` after the sequence it counts down from moved up by `by`, with `fresh` in the new places.
const fn moved(mask: u128, by: u32, fresh: bool) -> u128 {
    if by >= u128::BITS {
        return if fresh { u128::MAX } else { 0 };
    }
    let new = if fresh { (1 << by) - 1 } else { 0 };
    mask << by | new
}

/// The places of a mask that name a sequence at all: sequences start at one.
const fn named(largest_seq: u32) -> u128 {
    if largest_seq >= u128::BITS {
        u128::MAX
    } else {
        (1 << largest_seq) - 1
    }
}

/// A mask as where it differs from the one expected.
fn walk_mask<I: Io>(io: &mut I, table: usize, expected: u128, mask: u128) -> u128 {
    let differs = mask ^ expected;
    let flips = differs.count_ones();
    let count = io.symbol(
        UP_MASK + table,
        if flips > MASK_FLIPS {
            MASK_RAW
        } else {
            flips as u8
        },
    );
    if count == MASK_RAW {
        let [high, low] = [(mask >> 64) as u64, mask as u64];
        return u128::from(io.wide(high)) << 64 | u128::from(io.wide(low));
    }
    let (mut left, mut from, mut out) = (differs, 0u32, expected);
    for _ in 0..count {
        let at = left.trailing_zeros().min(u128::BITS - 1);
        left &= !(1 << at);
        let at = from.wrapping_add(io.number(UP_GAP + table, at.wrapping_sub(from)));
        out ^= 1u128.checked_shl(at).unwrap_or(0);
        from = at.wrapping_add(1);
    }
    out
}

/// `ahead` is how far the sequence should have moved.
fn walk_ack<I: Io>(io: &mut I, reference: &Ack, ahead: u32, ack: &Ack) -> Ack {
    let generation = match io.symbol(
        UP_GENERATION,
        match ack.generation.wrapping_sub(reference.generation) {
            0 => 0,
            1 => 1,
            _ => 2,
        },
    ) {
        0 => reference.generation,
        1 => reference.generation.wrapping_add(1),
        _ => io.word(32, ack.generation),
    };
    // A generation's sequences start over.
    let new = usize::from(generation != reference.generation);
    let from = if new == 0 { *reference } else { Ack::default() };
    let ahead = if new == 0 { ahead } else { 0 };
    let largest_seq = io.near(
        UP_SEQ + new,
        from.largest_seq.wrapping_add(ahead),
        ack.largest_seq,
    );
    let by = largest_seq.wrapping_sub(from.largest_seq);
    let received = walk_mask(
        io,
        0,
        moved(from.received, by, true) & named(largest_seq),
        ack.received,
    );
    let recovered = walk_mask(io, 1, moved(from.recovered, by, false), ack.recovered);
    let grant = io.near(UP_GRANT + (by as usize).min(3), reference.grant, ack.grant);
    let mz_refusals = io.near(UP_REFUSALS, reference.mz_refusals, ack.mz_refusals);
    Ack {
        generation,
        largest_seq,
        received,
        recovered,
        grant,
        mz_refusals,
    }
}

/// An input run's body, taken apart: `base | count | flags | geometry | shadow bits | records`,
/// each record behind its two-byte length.
#[derive(Clone, Copy)]
struct Run<'a> {
    base: u32,
    count: u8,
    flags: u8,
    geometry: &'a [u8],
    shadow: &'a [u8],
    records: &'a [u8],
}

impl<'a> Run<'a> {
    fn of(body: &'a [u8], geometry_bytes: usize) -> Option<Self> {
        let (&[b0, b1, b2, b3, count, flags], rest) =
            body.split_first_chunk::<RUN_HEADER_BYTES>()?;
        let (geometry, rest) = rest.split_at_checked(geometry_bytes)?;
        let (shadow, records) = rest.split_at_checked(usize::from(count).div_ceil(8))?;
        let run = Self {
            base: u32::from_be_bytes([b0, b1, b2, b3]),
            count,
            flags,
            geometry,
            shadow,
            records,
        };
        (flags < 16 && (flags & RUN_GEOMETRY != 0) == (geometry_bytes != 0)).then_some(run)
    }

    /// The next record of `rest`.
    fn record(rest: &mut &'a [u8]) -> Option<&'a [u8]> {
        let (len, after) = rest.split_first_chunk::<2>()?;
        let (record, after) = after.split_at_checked(usize::from(u16::from_be_bytes(*len)))?;
        *rest = after;
        Some(record)
    }

    fn shadowed(&self, index: usize) -> bool {
        self.shadow
            .get(index / 8)
            .is_some_and(|bits| bits >> (index % 8) & 1 != 0)
    }
}

/// What a run says of itself, ahead of its bytes: the sender's walk. `None` when the body is not
/// what the reader would write.
fn write_run(io: &mut Write<'_>, expected: u32, run: &Run<'_>, tail: &mut Vec<u8>) -> Option<()> {
    io.number(UP_COUNT, run.count.into());
    io.near(UP_BASE, expected, run.base.wrapping_add(run.count.into()));
    io.symbol(UP_FLAGS, run.flags);
    if run.flags & RUN_GEOMETRY != 0 {
        io.number(UP_GEOMETRY, run.geometry.len() as u32);
        tail.extend_from_slice(run.geometry);
    }
    let mut rest = run.records;
    for _ in 0..run.count {
        let record = Run::record(&mut rest)?;
        io.number(UP_LENGTH, record.len() as u32);
        tail.extend_from_slice(record);
    }
    for index in 0..usize::from(run.count) {
        io.raw(1, run.shadowed(index).into());
    }
    let spare = usize::from(run.count) % 8;
    let clean = spare == 0 || run.shadow.last().is_none_or(|bits| bits >> spare == 0);
    (rest.is_empty() && clean).then_some(())
}

/// The browser's half: what the daemon holds, and the form a datagram takes against it.
pub struct UpSender {
    sent: Box<[Option<Held>]>,
    /// One past the newest counter the daemon said it opened.
    opened: u64,
    ranges: Vec<u32>,
    longest: Vec<u32>,
    scratch: Vec<u8>,
    records: Vec<u8>,
    /// Every symbol coded, for the model's trainer.
    #[doc(hidden)]
    pub seen: Option<Vec<(u16, u8)>>,
}

impl Default for UpSender {
    fn default() -> Self {
        Self {
            sent: vec![None; REACH as usize].into_boxed_slice(),
            opened: 0,
            // Room for what a datagram takes, so that no block with a record's bytes is left
            // behind unwiped as one of these grows.
            ranges: Vec::with_capacity(1024),
            longest: Vec::with_capacity(1024),
            scratch: Vec::with_capacity(1200),
            records: Vec::with_capacity(1200),
            seen: None,
        }
    }
}

impl UpSender {
    /// The daemon's display header says it opened a counter just below `opened`.
    pub fn note_opened(&mut self, opened: u64) {
        self.opened = self.opened.max(opened);
    }

    /// The newest counter of this lane the daemon is known to have opened.
    pub fn acknowledged(&self) -> Option<u64> {
        self.opened.checked_sub(1)
    }

    fn reference(&self, counter: u64) -> (u8, Head) {
        self.acknowledged()
            .and_then(|at| {
                let held = self.sent[(at % REACH) as usize].filter(|held| held.counter == at)?;
                let near = (1..=REACH).contains(&counter.checked_sub(at)?);
                near.then_some(((block(counter) - block(at)) as u8, held.head))
            })
            .unwrap_or((NO_REFERENCE, Head::default()))
    }

    /// Write into `out` the form `ack` takes in the datagram with this counter.
    pub fn ack(&mut self, counter: u64, ack: &Ack, out: &mut Vec<u8>) {
        out.clear();
        let (back, reference) = self.reference(counter);
        let mut io = Write::new(&mut self.ranges, &mut self.longest, self.seen.as_mut());
        io.symbol(UP_KIND, KIND_ACK);
        io.symbol(UP_DISTANCE, back);
        walk_ack(
            &mut io,
            &reference.ack,
            reference.pace[ACKS].ahead(counter),
            ack,
        );
        push_stream(&self.ranges, 0, &mut self.scratch, out);
        self.hold(counter, reference.after_ack(counter, *ack));
    }

    /// Write into `out` the form an input run takes in the datagram with this counter. `body` is
    /// the run message's, with `geometry_bytes` of geometry behind its flags. False when it has
    /// none; nothing a client encodes is refused.
    pub fn run(
        &mut self,
        counter: u64,
        body: &[u8],
        geometry_bytes: usize,
        out: &mut Vec<u8>,
    ) -> bool {
        out.clear();
        self.records.clear();
        let Some(run) = Run::of(body, geometry_bytes) else {
            return false;
        };
        let bytes = run.geometry.len() + run.records.len();
        let Some(coded) = bytes.checked_sub(2 * usize::from(run.count)) else {
            return false;
        };
        let tail = coded > CODED_RECORD_BYTES;
        let (back, reference) = self.reference(counter);
        let mut io = Write::new(&mut self.ranges, &mut self.longest, self.seen.as_mut());
        io.symbol(UP_KIND, if tail { KIND_RUN_TAIL } else { KIND_RUN });
        io.symbol(UP_DISTANCE + 1, back);
        let expected = reference
            .next_input
            .wrapping_add(reference.pace[RUNS].ahead(counter));
        if write_run(&mut io, expected, &run, &mut self.records).is_none() {
            return false;
        }
        let state = if tail { RANS_L } else { 0 };
        if !tail {
            self.records
                .iter()
                .for_each(|&byte| _ = io.raw(8, byte.into()));
        }
        push_level(
            &self.ranges,
            Some(&self.longest),
            state,
            LEAST_RUN_BYTES,
            &mut self.scratch,
            out,
        );
        if tail {
            out.extend_from_slice(&self.records);
        }
        let next_input = run.base.wrapping_add(run.count.into());
        self.hold(counter, reference.after_run(counter, next_input));
        true
    }

    /// `ack` went out as it is in the datagram with this counter.
    pub fn note_full(&mut self, counter: u64, ack: &Ack) {
        self.hold(counter, Head::whole(counter, *ack));
    }

    /// Where the last run's records passed through, for the caller to wipe.
    pub fn passed_through(&mut self) -> (&mut [u32], [&mut [u8]; 2]) {
        (&mut self.ranges, [&mut self.scratch, &mut self.records])
    }

    fn hold(&mut self, counter: u64, head: Head) {
        self.sent[(counter % REACH) as usize] = Some(Held { counter, head });
    }
}

/// What a datagram turned out to carry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Up {
    Ack(Ack),
    /// An input run, whose body is in the buffer.
    Run,
}

/// The daemon's half: what it opened, and what it says of that.
pub struct UpReceiver {
    /// Empty until the first datagram, so a peer that sends none costs nothing.
    held: Vec<Option<Held>>,
    /// One past the newest counter opened.
    opened: u64,
    /// The counters stated as opened, by block: as far back as a datagram the replay window
    /// admits may name one.
    stated: [Option<u64>; STATED],
    /// One past the last of them.
    said: u64,
}

const STATED: usize = HELD / RESTATE as usize + 1;

impl Default for UpReceiver {
    fn default() -> Self {
        Self {
            held: Vec::new(),
            opened: 0,
            stated: [None; STATED],
            said: 0,
        }
    }
}

impl UpReceiver {
    /// What the display header states: one past the newest counter opened, as of when that last
    /// moved [`RESTATE`].
    pub fn state(&mut self) -> u64 {
        if self.opened >= self.said + RESTATE {
            self.said = self.opened;
            let at = self.opened - 1;
            self.stated[(block(at) % STATED as u64) as usize] = Some(at);
        }
        self.said
    }

    fn reference(&self, counter: u64, back: u8) -> Result<Head, LinkError> {
        if back == NO_REFERENCE {
            return Ok(Head::default());
        }
        let block_at = block(counter)
            .checked_sub(back.into())
            .ok_or(LinkError::Corrupt)?;
        self.stated[(block_at % STATED as u64) as usize]
            .filter(|&at| block(at) == block_at)
            .and_then(|at| {
                (*self.held.get((at % HELD as u64) as usize)?).filter(|held| held.counter == at)
            })
            .map(|held| held.head)
            .ok_or(LinkError::Unresolved)
    }

    fn hold(&mut self, counter: u64, head: Head) {
        if self.held.is_empty() {
            self.held.resize(HELD, None);
        }
        self.held[(counter % HELD as u64) as usize] = Some(Held { counter, head });
        self.opened = self.opened.max(counter + 1);
    }

    /// An acknowledgement arrived in its full form.
    pub fn note_full(&mut self, counter: u64, ack: &Ack) {
        self.hold(counter, Head::whole(counter, *ack));
    }

    /// Read the datagram with this counter, putting an input run's body behind what `out` holds.
    /// Call it for every datagram the AEAD opened.
    pub fn expand(
        &mut self,
        counter: u64,
        plain: &[u8],
        out: &mut Vec<u8>,
    ) -> Result<Up, LinkError> {
        let mut io = Read::new(plain);
        let kind = io.symbol(UP_KIND, 0);
        if kind > KIND_RUN_TAIL {
            return Err(LinkError::Corrupt);
        }
        let back = io.symbol(UP_DISTANCE + usize::from(kind != KIND_ACK), 0);
        let reference = self.reference(counter, back)?;
        if kind == KIND_ACK {
            let ack = walk_ack(
                &mut io,
                &reference.ack,
                reference.pace[ACKS].ahead(counter),
                &Ack::default(),
            );
            if io.state != 0 || io.at != plain.len() {
                return Err(LinkError::Corrupt);
            }
            self.hold(counter, reference.after_ack(counter, ack));
            return Ok(Up::Ack(ack));
        }
        let expected = reference
            .next_input
            .wrapping_add(reference.pace[RUNS].ahead(counter));
        let next_input = read_run(&mut io, expected, kind == KIND_RUN_TAIL, plain, out)?;
        self.hold(counter, reference.after_run(counter, next_input));
        Ok(Up::Run)
    }
}

/// The reader's walk of a run, into its body. Returns the input sequence after it.
fn read_run(
    io: &mut Read<'_>,
    expected: u32,
    tail: bool,
    plain: &[u8],
    out: &mut Vec<u8>,
) -> Result<u32, LinkError> {
    let count = u8::try_from(io.number(UP_COUNT, 0)).map_err(|_| LinkError::Corrupt)?;
    let base = io.near(UP_BASE, expected, 0).wrapping_sub(count.into());
    let flags = io.symbol(UP_FLAGS, 0);
    let geometry = if flags & RUN_GEOMETRY != 0 {
        io.number(UP_GEOMETRY, 0) as usize
    } else {
        0
    };
    let records = usize::from(count);
    // The lengths come first, each where it belongs; the bytes between them follow.
    let most = if tail {
        plain.len()
    } else {
        CODED_RECORD_BYTES
    };
    if geometry > most {
        return Err(LinkError::Corrupt);
    }
    let start = out.len() + RUN_HEADER_BYTES;
    out.extend_from_slice(&base.to_be_bytes());
    out.extend_from_slice(&[count, flags]);
    out.resize(start + geometry + records.div_ceil(8), 0);
    let shadow = start + geometry;
    let mut total = geometry;
    for _ in 0..records {
        let len = io.number(UP_LENGTH, 0) as usize;
        total = total.saturating_add(len);
        if total > most {
            return Err(LinkError::Corrupt);
        }
        out.extend_from_slice(
            &u16::try_from(len)
                .map_err(|_| LinkError::Corrupt)?
                .to_be_bytes(),
        );
        out.resize(out.len() + len, 0);
    }
    for index in 0..records {
        out[shadow + index / 8] |= (io.raw(1, 0) as u8) << (index % 8);
    }
    let mut rest = plain.get(io.at..).unwrap_or(&[]);
    if tail && (io.state != RANS_L || rest.len() != total) {
        return Err(LinkError::Corrupt);
    }
    let mut fill = |io: &mut Read<'_>, to: &mut [u8]| {
        if tail {
            if let Some((bytes, after)) = rest.split_at_checked(to.len()) {
                to.copy_from_slice(bytes);
                rest = after;
            }
        } else {
            raw_bytes(io, to);
        }
    };
    fill(io, &mut out[start..shadow]);
    let mut at = shadow + records.div_ceil(8);
    for _ in 0..records {
        let len = usize::from(u16::from_be_bytes([out[at], out[at + 1]]));
        fill(io, &mut out[at + 2..at + 2 + len]);
        at += 2 + len;
    }
    if !tail && (io.state != 0 || io.at != plain.len()) {
        return Err(LinkError::Corrupt);
    }
    Ok(base.wrapping_add(count.into()))
}

#[cfg(test)]
#[path = "link_up_tests.rs"]
mod tests;
