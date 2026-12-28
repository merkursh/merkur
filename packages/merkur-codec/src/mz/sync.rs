//! Which state a frame is coded against, and how both ends come to hold it.
//!
//! The model learns from datagrams the browser acknowledged, in the order they were sent. A frame
//! says how far that went when it was coded: the newest datagram considered, and those before it
//! that were left out because no acknowledgement of them had come. The browser holds every
//! datagram it received until a frame says what became of it, so it takes the same steps, and
//! what it is told of a step it is told until a frame that told it was acknowledged. Nothing is
//! guessed: a step it cannot take makes the frame a lost datagram.
//!
//! A frame that arrives late names an older state. The browser takes its last steps back, reads
//! the frame, and takes them again when a newer frame asks.
#![expect(
    clippy::cast_possible_truncation,
    clippy::indexing_slicing,
    reason = "at most sixteen holes, whose length fills one byte"
)]

use super::arena::Undo;
use super::coder::Follow;
use super::walk::{Model, Rows, Shown};
use std::collections::{BTreeMap, VecDeque};

/// A resource bound, and a rule both ends keep: datagrams the sender learns from past the last
/// point the browser is known to have reached. One further on is left out.
pub const MZ_REACH: u32 = 128;
/// A resource bound: row bytes a browser holds of datagrams it was not told about yet.
pub const MZ_WAITING_BYTES: usize = 8 << 20;
/// A resource bound: what a browser holds to take steps back, past the newest step.
const UNDO_BYTES: usize = 2 << 20;
/// A resource bound: ranges left out since the last point the browser is known to have reached.
const HOLES: usize = 16;
/// The step weights learn at.
const STEP: i32 = 16;

/// The first byte of a payload's head, a bit each.
const HEAD_TYPED: u8 = 1;
const HEAD_OWN: u8 = 2;
const HEAD_FRESH: u8 = 4;
const HEAD_AFTER: u8 = 8;
const HEAD_BITS: u8 = 15;
/// Then, of a typed frame, how many zeros follow its stream.
const HEAD_LEVEL: u8 = 7 << 4;

/// What an MZ payload says of its state, in front of its stream. `rest` is what most frames have
/// nothing to say in: where the state began, and what was left out of it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MzHead<'a> {
    pub flags: u8,
    /// The newest datagram of the frame's generation that was considered.
    pub own: Option<u32>,
    pub rest: &'a [u8],
}

impl<'a> MzHead<'a> {
    /// The most bytes `rest` takes: a base and two sets of ranges.
    pub const REST: usize = 192;

    /// The bit of `flags` that says the frame may be the echo of a key.
    pub(crate) const TYPED: u8 = HEAD_TYPED;
    /// The bit of `flags` that says `own` follows.
    pub(crate) const OWN: u8 = HEAD_OWN;

    /// Say in `flags`, a typed frame's, that `zeros` follow its stream, or as many as it can say.
    pub(super) fn level(flags: &mut u8, zeros: usize) -> usize {
        let zeros = zeros.min(usize::from(HEAD_LEVEL >> 4));
        *flags |= (zeros as u8) << 4;
        zeros
    }

    /// The zeros after the stream.
    pub(crate) fn zeros(&self) -> usize {
        usize::from((self.flags & HEAD_LEVEL) >> 4)
    }

    pub fn write(&self, out: &mut Vec<u8>) {
        out.push(
            self.flags & (HEAD_BITS | HEAD_LEVEL) | if self.own.is_some() { HEAD_OWN } else { 0 },
        );
        if let Some(own) = self.own {
            out.extend_from_slice(&own.to_be_bytes());
        }
        out.push(self.rest.len() as u8);
        out.extend_from_slice(self.rest);
    }

    /// The head `payload` opens with, and its stream.
    pub fn read(payload: &'a [u8]) -> Option<(Self, &'a [u8])> {
        let (&flags, mut payload) = payload.split_first()?;
        if flags & !(HEAD_BITS | HEAD_LEVEL) != 0
            || flags & HEAD_LEVEL != 0 && flags & HEAD_TYPED == 0
        {
            return None;
        }
        let mut own = None;
        if flags & HEAD_OWN != 0 {
            let (seq, rest) = payload.split_first_chunk()?;
            own = Some(u32::from_be_bytes(*seq));
            payload = rest;
        }
        let (&len, payload) = payload.split_first()?;
        let (rest, stream) = payload.split_at_checked(len.into())?;
        if rest.len() > Self::REST {
            return None;
        }
        Some((
            Self {
                flags: flags & !HEAD_OWN,
                own,
                rest,
            },
            stream,
        ))
    }
}

/// Ranges of sequences left out, both ends in, ascending.
type Holes = Vec<(u32, u32)>;

fn write_holes(top: u32, holes: &[(u32, u32)], out: &mut Vec<u8>) {
    let mut top = top;
    for &(from, to) in holes.iter().rev() {
        crate::encode_varint_u32(out, top.wrapping_sub(to));
        crate::encode_varint_u32(out, to.wrapping_sub(from));
        top = from;
    }
}

fn read_holes(top: u32, bytes: &[u8], holes: &mut Holes) -> Option<()> {
    holes.clear();
    let (mut at, mut top) = (0, top);
    while at < bytes.len() {
        let to = top.checked_sub(crate::decode_varint_u32(bytes, &mut at).ok()?)?;
        let from = to.checked_sub(crate::decode_varint_u32(bytes, &mut at).ok()?)?;
        holes.push((from, to));
        top = from;
    }
    holes.reverse();
    // Each range is apart from the next.
    holes
        .windows(2)
        .all(|pair| pair[0].1 < pair[1].0)
        .then_some(())
}

/// One datagram's rows, as row-layout bytes.
#[derive(Clone, Debug, Default)]
struct Kept {
    shown: Shown,
    count: u16,
    last_row: u16,
    bytes: Vec<u8>,
}

impl Kept {
    /// Add rows below those already here: a snapshot's come chunk by chunk.
    fn add(&mut self, shown: Shown, count: u16, bytes: &[u8]) {
        let row = |at: usize| {
            bytes
                .get(at..at + 2)
                .map_or(0, |row| u16::from_be_bytes([row[0], row[1]]))
        };
        if count == 0 || self.count != 0 && row(0) <= self.last_row {
            return;
        }
        if self.count == 0 {
            self.shown = shown;
        }
        self.count += count;
        self.bytes.extend_from_slice(bytes);
        self.last_row = super::layout::last_row(bytes, count).unwrap_or(u16::MAX);
    }
}

/// Take the step `kept` is.
fn learn(model: &mut Model, rows: &mut Rows, kept: &Kept, undo: &mut Undo) -> bool {
    if super::layout::parse(&kept.bytes, kept.count, rows).is_none() {
        return false;
    }
    model.p.step = STEP;
    let told = model.frame(&mut Follow, &kept.shown, kept.count, rows, |_, _| ());
    model.p.step = 0;
    if told.is_err() {
        model.p.arena.roll_back();
        return false;
    }
    model.settle(rows);
    model.p.arena.commit(undo);
    true
}

/// Where a generation's states begin.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Base {
    /// What training left, for the sender's nth beginning.
    Fresh(u8),
    /// The last state of an earlier generation.
    After {
        generation: u32,
        seq: u32,
        holes: Holes,
    },
}

/// What a sent frame told of its state, for when it is acknowledged.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MzTold {
    chain: u32,
    own: Option<u32>,
}

impl MzTold {
    pub(super) fn own(self) -> Option<u32> {
        self.own
    }
}

/// The sender's model and what its browser is known to hold of it.
pub struct MzSender {
    model: Option<Box<Model>>,
    rows: Rows,
    undo: Undo,
    base: Base,
    /// Which base this is, counted, and whether the browser is known to have reached it.
    chain: u32,
    reached: bool,
    fresh: u8,
    generation: u32,
    /// The newest datagram of the generation that was considered.
    own: Option<u32>,
    /// What was left out up to it, past the last point the browser is known to have reached.
    holes: Holes,
    known: Option<u32>,
    /// Datagrams that went out, until they are considered.
    sent: VecDeque<(u32, Kept)>,
    sent_bytes: usize,
    /// Rows of the datagrams being made, until each has its sequence.
    held: Vec<Kept>,
    /// Those acknowledged since the last [`Self::settle`], and what their frames told.
    acknowledged: Vec<(u32, Option<MzTold>)>,
    /// Datagrams up to this one went out before the state was begun afresh.
    floor: Option<u32>,
    /// The point the next generation's snapshot was coded after.
    offered: Option<u32>,
    spare: Vec<Vec<u8>>,
    /// The lowest column the cursor stood in, by row, since the datagram the model has the row of,
    /// as far as datagrams were considered or dropped.
    since: [u16; crate::MAX_TERMINAL_ROWS],
}

impl Default for MzSender {
    fn default() -> Self {
        Self {
            model: None,
            rows: Rows::default(),
            undo: Undo::default(),
            base: Base::Fresh(0),
            chain: 0,
            reached: false,
            fresh: 0,
            generation: 1,
            own: None,
            holes: Vec::new(),
            known: None,
            sent: VecDeque::new(),
            sent_bytes: 0,
            held: Vec::new(),
            acknowledged: Vec::new(),
            floor: None,
            offered: None,
            spare: Vec::new(),
            since: [u16::MAX; crate::MAX_TERMINAL_ROWS],
        }
    }
}

/// A resource bound: row buffers a sender keeps for reuse, one for each datagram a flush can make.
const SPARES: usize = crate::MAX_TERMINAL_ROWS;

impl MzSender {
    /// The model frames are coded against, and what to say of it.
    pub(super) fn state(
        &mut self,
        next: bool,
        typed: bool,
        rest: &mut Vec<u8>,
    ) -> (&mut Model, u8, MzTold) {
        rest.clear();
        if next {
            self.close_generation();
        }
        let mut flags = if typed { HEAD_TYPED } else { 0 };
        let told;
        if next && let Some(seq) = self.own {
            // The generation this frame opens begins where this one is.
            self.offered = Some(seq);
            flags |= HEAD_AFTER;
            write_after(self.generation, seq, &self.holes, rest);
            told = MzTold {
                chain: self.chain.wrapping_add(1),
                own: None,
            };
        } else {
            if !self.reached {
                match &self.base {
                    Base::Fresh(id) => {
                        flags |= HEAD_FRESH;
                        rest.push(*id);
                    }
                    Base::After {
                        generation,
                        seq,
                        holes,
                    } => {
                        flags |= HEAD_AFTER;
                        write_after(*generation, *seq, holes, rest);
                    }
                }
            }
            if let Some(own) = self.own {
                write_holes(own, &self.holes, rest);
            }
            told = MzTold {
                chain: self.chain,
                own: self.own,
            };
        }
        (
            self.model
                .get_or_insert_with(|| Box::new(Model::new(super::trained()))),
            flags,
            told,
        )
    }

    /// The lowest column the cursor stood in since the model's copy of a row went out, for the row
    /// above the one it is in and for that one.
    pub(super) fn since(&self, shown: &Shown) -> (u16, u16) {
        let lowest = |row: Option<u16>| {
            let Some(row) = row else { return u16::MAX };
            self.sent
                .iter()
                .map(|(_, kept)| kept)
                .chain(&self.held)
                .filter(|kept| kept.shown.cols != 0 && kept.shown.cursor_row == row)
                .map(|kept| kept.shown.cursor_col)
                .chain(self.since.get(usize::from(row)).copied())
                .min()
                .unwrap_or(u16::MAX)
        };
        (
            lowest(shown.cursor_row.checked_sub(1)),
            lowest(Some(shown.cursor_row)),
        )
    }

    /// Datagram `shown` is behind what the model is taught next.
    fn pass(&mut self, shown: &Shown) {
        if shown.cols != 0
            && let Some(since) = self.since.get_mut(usize::from(shown.cursor_row))
        {
            *since = (*since).min(shown.cursor_col);
        }
    }

    /// Hold the `count` rows of a datagram that has no sequence yet, `raw` when they go as they
    /// are, and say which it is for [`Self::sent`].
    pub fn hold(&mut self, shown: Shown, count: u16, rows: &[u8], raw: bool) -> usize {
        let mut kept = Kept {
            shown,
            bytes: self.spare.pop().unwrap_or_default(),
            ..Kept::default()
        };
        // Rows sent as they are may be the echo of a key: what a raw frame shows before its
        // cursor teaches nothing, and the browser can tell a raw frame by itself.
        kept.add(
            Shown {
                typed: shown.typed || raw,
                ..shown
            },
            count,
            rows,
        );
        self.held.push(kept);
        self.held.len() - 1
    }

    /// Drop what is held: those datagrams went out by now, or never will.
    pub fn drop_held(&mut self) {
        while let Some(kept) = self.held.pop() {
            self.pass(&kept.shown);
            self.recycle(kept.bytes);
        }
    }

    /// The `held` datagram goes out as `seq` of the current generation.
    pub fn sent(&mut self, seq: u32, held: usize) {
        let Some(kept) = self.held.get_mut(held).map(std::mem::take) else {
            return;
        };
        // A sequence no datagram went out with is taken again.
        while let Some((_, stale)) = self.sent.pop_back_if(|(last, _)| *last >= seq) {
            self.sent_bytes -= stale.bytes.len();
            self.recycle(stale.bytes);
        }
        self.sent_bytes += kept.bytes.len();
        self.sent.push_back((seq, kept));
        self.bound_sent();
    }

    /// The snapshot that opens the current generation, datagram 0 of it, goes out with these
    /// rows, `raw` when they go as they are. Its chunks are given in order.
    pub fn sent_snapshot(&mut self, shown: Shown, count: u16, rows: &[u8], raw: bool) {
        if self.sent.front().is_none_or(|&(seq, _)| seq != 0) {
            self.sent.push_front((
                0,
                Kept {
                    bytes: self.spare.pop().unwrap_or_default(),
                    ..Kept::default()
                },
            ));
        }
        if let Some((_, kept)) = self.sent.front_mut() {
            let was = kept.bytes.len();
            kept.add(
                Shown {
                    typed: shown.typed || raw,
                    ..shown
                },
                count,
                rows,
            );
            self.sent_bytes += kept.bytes.len() - was;
        }
        self.bound_sent();
    }

    fn bound_sent(&mut self) {
        while self.sent_bytes > MZ_WAITING_BYTES {
            self.drop_oldest();
        }
    }

    fn drop_oldest(&mut self) {
        if let Some((_, kept)) = self.sent.pop_front() {
            self.sent_bytes -= kept.bytes.len();
            self.pass(&kept.shown);
            self.recycle(kept.bytes);
        }
    }

    /// The browser acknowledged datagram `seq` of the current generation; `told` is what its frame
    /// said of its state, when it was MZ.
    pub fn acknowledge(&mut self, seq: u32, told: Option<MzTold>) {
        self.acknowledged.push((seq, told));
    }

    fn recycle(&mut self, mut bytes: Vec<u8>) {
        if self.spare.len() < SPARES {
            bytes.clear();
            self.spare.push(bytes);
        }
    }

    /// Learn from what was acknowledged.
    pub fn settle(&mut self) {
        let mut acknowledged = std::mem::take(&mut self.acknowledged);
        acknowledged.sort_unstable_by_key(|&(seq, _)| seq);
        for (seq, told) in acknowledged.drain(..) {
            self.consider(seq, told);
        }
        self.acknowledged = acknowledged;
    }

    fn consider(&mut self, seq: u32, told: Option<MzTold>) {
        let next = self.own.map_or(0, |own| own.wrapping_add(1));
        while self.sent.front().is_some_and(|&(oldest, _)| oldest < seq) {
            self.drop_oldest();
        }
        let entry = self
            .sent
            .pop_front_if(|(oldest, _)| *oldest == seq)
            .map(|(_, kept)| kept);
        if let Some(kept) = &entry {
            self.sent_bytes -= kept.bytes.len();
            self.pass(&kept.shown);
        }
        if let Some(told) = told
            && told.chain == self.chain
        {
            // A browser that was only told where a generation begins has not moved there yet.
            self.reached |= told.own.is_some() || matches!(self.base, Base::Fresh(_));
            self.known = self.known.max(told.own);
            if let Some(known) = self.known {
                self.holes.retain(|&(_, to)| to > known);
                if let Some(first) = self.holes.first_mut() {
                    first.0 = first.0.max(known + 1);
                }
            }
        }
        if seq < next {
            // Already left out.
            if let Some(kept) = entry {
                self.recycle(kept.bytes);
            }
            return;
        }
        let from = self.known.max(self.floor).unwrap_or(0);
        // One no longer kept cannot be learnt from here either.
        let out = seq <= self.floor.unwrap_or(0) && self.floor.is_some()
            || seq.saturating_sub(from) > MZ_REACH
            || self.holes.len() >= HOLES
            || entry.is_none();
        let upto = if out { seq } else { seq.wrapping_sub(1) };
        if seq > next || out {
            match self.holes.last_mut() {
                Some(last) if last.1.wrapping_add(1) == next => last.1 = upto,
                _ => self.holes.push((next, upto)),
            }
        }
        self.own = Some(seq);
        let Some(kept) = entry else { return };
        if !out && kept.count != 0 {
            let model = self
                .model
                .get_or_insert_with(|| Box::new(Model::new(super::trained())));
            if learn(model, &mut self.rows, &kept, &mut self.undo) {
                for entry in &self.rows.entries {
                    if let Some(since) = self.since.get_mut(usize::from(entry.row)) {
                        *since = u16::MAX;
                    }
                }
            }
        }
        self.recycle(kept.bytes);
    }

    /// Display generation `generation` began: its states follow the last of the one before.
    pub fn begin_generation(&mut self, generation: u32) {
        self.settle();
        self.close_generation();
        if let Some(seq) = self.own {
            let holes = std::mem::take(&mut self.holes);
            self.base = Base::After {
                generation: self.generation,
                seq,
                holes,
            };
            // What the snapshot said counts if nothing was learnt since.
            self.chain = self
                .chain
                .wrapping_add(if self.offered == Some(seq) { 1 } else { 2 });
            self.reached = false;
        }
        self.offered = None;
        self.generation = generation;
        self.own = None;
        self.known = None;
        self.floor = None;
        self.holes.clear();
        while !self.sent.is_empty() {
            self.drop_oldest();
        }
    }

    /// Before a snapshot is coded for the next generation: a generation the browser is not known
    /// to have reached the base of is not one the next can begin after.
    fn close_generation(&mut self) {
        if !self.reached && self.own.is_some() {
            self.reset();
        }
    }

    /// Begin again from what training left: the browser holds something else.
    pub fn reset(&mut self) {
        self.fresh = self.fresh.wrapping_add(1);
        self.base = Base::Fresh(self.fresh);
        self.chain = self.chain.wrapping_add(3);
        self.reached = false;
        self.floor = self
            .sent
            .back()
            .map(|&(seq, _)| seq)
            .max(self.own)
            .max(self.floor);
        self.own = None;
        self.known = None;
        self.offered = None;
        self.holes.clear();
        self.acknowledged.clear();
        if let Some(model) = &mut self.model {
            model.reset();
        }
    }

    /// Whether anything was learnt since the last beginning.
    pub fn learnt(&self) -> bool {
        self.own.is_some() || matches!(self.base, Base::After { .. })
    }

    /// Bytes held, for accounting.
    pub fn bytes(&self) -> usize {
        self.model.as_ref().map_or(0, |model| model.bytes())
            + self.rows.bytes()
            + self.undo.bytes()
            + self
                .sent
                .iter()
                .map(|(_, kept)| kept.bytes.capacity())
                .sum::<usize>()
            + self.spare.iter().map(Vec::capacity).sum::<usize>()
    }
}

fn write_after(generation: u32, seq: u32, holes: &[(u32, u32)], out: &mut Vec<u8>) {
    out.extend_from_slice(&generation.to_be_bytes());
    out.extend_from_slice(&seq.to_be_bytes());
    let at = out.len();
    out.push(0);
    write_holes(seq, holes, out);
    out[at] = (out.len() - at - 1) as u8;
}

/// Why a payload was not decoded.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MzError {
    /// The frame names a state this end cannot reach: the sender's view of it was wrong.
    Unresolved,
    /// The frame came so late that its state is gone. It counts as lost.
    Late,
    /// Not something a sender writes.
    Corrupt,
}

/// A step taken: a datagram learnt from, and what it takes to undo it.
struct Step {
    generation: u32,
    seq: u32,
    kept: Kept,
    undo: Undo,
}

impl Step {
    fn bytes(&self) -> usize {
        self.undo.bytes() + self.kept.bytes.capacity()
    }
}

/// The browser's model, and what it takes to reach the state a frame names.
#[derive(Default)]
pub struct MzReceiver {
    model: Option<Box<Model>>,
    rows: Rows,
    /// Which beginning the state follows, and the earliest datagram that said so. A frame before
    /// it that names no beginning is of a state before; one after it is of this one, because the
    /// sender stops naming a beginning only when a datagram that did was acknowledged.
    fresh: Option<u8>,
    begun: (u32, u32),
    /// The generation whose datagrams were last considered, and the first of them that was not.
    reached: u32,
    next: u32,
    /// The last steps, oldest first, and how many of them stand.
    steps: VecDeque<Step>,
    standing: usize,
    steps_bytes: usize,
    /// The newest step that can no longer be taken back.
    settled: Option<(u32, u32)>,
    /// Datagrams received and not yet considered, by generation and sequence.
    waiting: BTreeMap<(u32, u32), Kept>,
    waiting_bytes: usize,
    holes: Holes,
    /// The newest display generation a frame arrived of; 0 before any.
    generation: u32,
    refusals: u32,
    /// Whether a frame was refused since the state last began.
    refused: bool,
}

impl MzReceiver {
    /// Forget everything: the grid the rows describe is gone. The refusal count starts over, as
    /// the sender's reading of it does when the resume claims no grid.
    pub fn clear(&mut self) {
        let model = self.model.take();
        *self = Self {
            model,
            ..Self::default()
        };
    }

    /// A frame of display generation `generation` arrived.
    pub fn observe_generation(&mut self, generation: u32) {
        if generation != 0 && (self.generation == 0 || older(self.generation, generation)) {
            self.generation = generation;
        }
    }

    /// Datagram `seq` of `generation` arrived with these rows as they are.
    pub fn keep(&mut self, generation: u32, seq: u32, shown: Shown, count: u16, rows: &[u8]) {
        self.observe_generation(generation);
        self.wait(
            generation,
            seq,
            Shown {
                typed: true,
                ..shown
            },
            count,
            rows,
        );
    }

    fn wait(&mut self, generation: u32, seq: u32, shown: Shown, count: u16, rows: &[u8]) {
        let next = if generation == self.reached {
            self.next
        } else {
            0
        };
        if generation != self.reached && self.reached != 0 && !older(self.reached, generation)
            || seq < next
            || self.waiting_bytes + rows.len() > MZ_WAITING_BYTES
        {
            return;
        }
        let kept = self.waiting.entry((generation, seq)).or_default();
        if seq != 0 && kept.count != 0 {
            return;
        }
        let was = kept.bytes.len();
        kept.add(shown, count, rows);
        self.waiting_bytes += kept.bytes.len() - was;
        // The sender learns from none further on than its reach past the state it knows of. Those
        // further on still are kept while they are the newest: it may have begun afresh.
        if self.waiting.len() > 2 * MZ_REACH as usize {
            let beyond = (generation, next.saturating_add(MZ_REACH));
            if let Some(&oldest) = self
                .waiting
                .range((
                    std::ops::Bound::Excluded(beyond),
                    std::ops::Bound::Unbounded,
                ))
                .next()
                .map(|(key, _)| key)
                && let Some(kept) = self.waiting.remove(&oldest)
            {
                self.waiting_bytes -= kept.bytes.len();
            }
        }
    }

    /// Decode the payload of datagram `seq` of display generation `generation` (0: its snapshot,
    /// one call for each chunk in order), shown as `shown`, of `count` rows, into `out`.
    pub fn decode(
        &mut self,
        generation: u32,
        seq: u32,
        shown: Shown,
        payload: &[u8],
        count: u16,
        out: &mut Vec<u8>,
    ) -> Result<(), MzError> {
        self.observe_generation(generation);
        let result = self.decode_frame(generation, seq, shown, payload, count, out);
        match result {
            Ok(typed) => {
                self.wait(generation, seq, Shown { typed, ..shown }, count, out);
                Ok(())
            }
            Err(error) => {
                // One refusal has the sender begin afresh; more of the same would have it do so again.
                if generation == self.generation && error == MzError::Unresolved && !self.refused {
                    self.refused = true;
                    self.refusals = self.refusals.wrapping_add(1);
                }
                Err(error)
            }
        }
    }

    fn decode_frame(
        &mut self,
        generation: u32,
        seq: u32,
        shown: Shown,
        payload: &[u8],
        count: u16,
        out: &mut Vec<u8>,
    ) -> Result<bool, MzError> {
        out.clear();
        let (head, stream) = MzHead::read(payload).ok_or(MzError::Corrupt)?;
        self.reach(generation, seq, &head)?;
        let typed = head.flags & HEAD_TYPED != 0;
        // Any other key's stream would have been as long.
        let (stream, zeros) = stream
            .split_at_checked(stream.len().wrapping_sub(head.zeros()))
            .ok_or(MzError::Corrupt)?;
        if zeros.iter().any(|&byte| byte != 0) {
            return Err(MzError::Corrupt);
        }
        let mut io = super::coder::Read::new(stream).ok_or(MzError::Corrupt)?;
        let model = self
            .model
            .get_or_insert_with(|| Box::new(Model::new(super::trained())));
        self.rows.clear();
        let read = model.frame(
            &mut io,
            &Shown { typed, ..shown },
            count,
            &mut self.rows,
            |_, _| (),
        );
        model.p.arena.roll_back();
        if read.is_err() || !io.finished() {
            return Err(MzError::Corrupt);
        }
        super::layout::print(&self.rows, out);
        if out.len() > crate::MAX_DISPLAY_FRAME_BYTES {
            return Err(MzError::Corrupt);
        }
        Ok(typed)
    }

    /// Bring the model to the state `head` names for a frame of `generation`.
    fn reach(&mut self, generation: u32, seq: u32, head: &MzHead<'_>) -> Result<(), MzError> {
        let mut rest = head.rest;
        if self.reached != 0 && older(generation, self.reached) {
            return Err(MzError::Late);
        }
        if head.flags & HEAD_FRESH != 0 {
            let (&id, after) = rest.split_first().ok_or(MzError::Corrupt)?;
            rest = after;
            // Beginnings are counted within a generation: one a newer generation names is new,
            // whatever its count, as when the sender itself is.
            let same = self.fresh.filter(|_| generation == self.reached);
            match same.map(|fresh| id.wrapping_sub(fresh)) {
                Some(0) => {}
                Some(back) if back >= 128 => return Err(MzError::Late),
                _ => {
                    self.begin(id, generation);
                    self.begun = (generation, seq);
                }
            }
            if self.begun.0 == generation {
                self.begun.1 = self.begun.1.min(seq);
            }
        } else if self.begun.0 == generation && seq < self.begun.1 {
            return Err(MzError::Late);
        } else if head.flags & HEAD_AFTER != 0 {
            let (before, after) = rest.split_first_chunk::<4>().ok_or(MzError::Corrupt)?;
            let (seq, after) = after.split_first_chunk::<4>().ok_or(MzError::Corrupt)?;
            let (&len, after) = after.split_first().ok_or(MzError::Corrupt)?;
            let (holes, after) = after.split_at_checked(len.into()).ok_or(MzError::Corrupt)?;
            rest = after;
            let (before, seq) = (u32::from_be_bytes(*before), u32::from_be_bytes(*seq));
            if self.reached != generation {
                if self.reached != before {
                    return Err(MzError::Unresolved);
                }
                self.seek(seq, holes)?;
                if head.own.is_some() {
                    self.reached = generation;
                    self.next = 0;
                }
            }
        } else if self.reached != generation {
            return Err(MzError::Unresolved);
        }
        match head.own {
            Some(own) => self.seek(own, rest),
            None if self.reached != generation => Ok(()),
            // The state the generation began in.
            None => {
                if self
                    .settled
                    .is_some_and(|(settled, _)| settled == generation)
                {
                    return Err(MzError::Late);
                }
                let at = self
                    .steps
                    .iter()
                    .take_while(|step| step.generation != generation)
                    .count();
                self.stand(at);
                Ok(())
            }
        }
    }

    /// Begin again from what training left.
    fn begin(&mut self, id: u8, generation: u32) {
        if let Some(model) = &mut self.model {
            model.reset();
        }
        self.fresh = Some(id);
        self.refused = false;
        self.steps.clear();
        self.standing = 0;
        self.steps_bytes = 0;
        self.settled = None;
        self.reached = generation;
        self.next = 0;
        self.forget();
    }

    /// Stand at datagram `own` of the generation reached, what `holes` says left out.
    fn seek(&mut self, own: u32, holes: &[u8]) -> Result<(), MzError> {
        let generation = self.reached;
        if own < self.next {
            if self
                .settled
                .is_some_and(|(settled, seq)| settled == generation && seq > own)
            {
                return Err(MzError::Late);
            }
            let at = self
                .steps
                .iter()
                .take_while(|step| step.generation != generation || step.seq <= own)
                .count();
            self.stand(at);
            return Ok(());
        }
        let mut left_out = std::mem::take(&mut self.holes);
        let read = read_holes(own, holes, &mut left_out);
        let result = if read.is_some() {
            self.advance(own, &left_out)
        } else {
            Err(MzError::Corrupt)
        };
        self.holes = left_out;
        result
    }

    fn advance(&mut self, own: u32, holes: &[(u32, u32)]) -> Result<(), MzError> {
        let (generation, next) = (self.reached, self.next);
        let out = |seq: u32| holes.iter().any(|&(from, to)| (from..=to).contains(&seq));
        let left_out: u64 = holes
            .iter()
            .filter(|hole| hole.1 >= next)
            .map(|&(from, to)| u64::from(to - from.max(next)) + 1)
            .sum();
        let wanted = u64::from(own - next) + 1 - left_out.min(u64::from(own - next) + 1);
        let held = self
            .waiting
            .range((generation, next)..=(generation, own))
            .filter(|((_, seq), _)| !out(*seq))
            .count();
        if held as u64 != wanted {
            return Err(MzError::Unresolved);
        }
        self.stand(self.steps.len());
        while let Some(entry) = self.waiting.first_entry() {
            let &(of, seq) = entry.key();
            if of == generation && seq > own || older(generation, of) {
                break;
            }
            let kept = entry.remove();
            self.waiting_bytes -= kept.bytes.len();
            if of != generation || out(seq) || kept.count == 0 {
                continue;
            }
            let mut undo = Undo::default();
            let model = self
                .model
                .get_or_insert_with(|| Box::new(Model::new(super::trained())));
            if learn(model, &mut self.rows, &kept, &mut undo) {
                let step = Step {
                    generation,
                    seq,
                    kept,
                    undo,
                };
                self.steps_bytes += step.bytes();
                self.steps.push_back(step);
                self.standing += 1;
            }
        }
        self.next = own.saturating_add(1);
        while self.steps_bytes > UNDO_BYTES && self.steps.len() > 1 {
            let Some(oldest) = self.steps.pop_front() else {
                break;
            };
            self.standing -= 1;
            self.steps_bytes -= oldest.bytes();
            self.settled = Some((oldest.generation, oldest.seq));
        }
        Ok(())
    }

    /// Have the first `at` steps stand.
    fn stand(&mut self, at: usize) {
        let Some(model) = &mut self.model else { return };
        while self.standing > at {
            self.standing -= 1;
            if let Some(step) = self.steps.get(self.standing) {
                model.p.arena.take_back(&step.undo);
            }
        }
        while self.standing < at {
            if let Some(step) = self.steps.get_mut(self.standing) {
                learn(model, &mut self.rows, &step.kept, &mut step.undo);
            }
            self.standing += 1;
        }
    }

    /// Drop what waits for generations before the one reached.
    fn forget(&mut self) {
        let reached = self.reached;
        self.waiting
            .retain(|&(generation, _), _| !older(generation, reached));
        self.waiting_bytes = self.waiting.values().map(|kept| kept.bytes.len()).sum();
    }

    /// Times a frame of the current generation named a state this end could not reach, once for
    /// each beginning, wrapping.
    pub fn refusals(&self) -> u32 {
        self.refusals
    }

    /// Bytes held, for accounting.
    pub fn held_bytes(&self) -> usize {
        self.model.as_ref().map_or(0, |model| model.bytes())
            + self.rows.bytes()
            + self.steps_bytes
            + self.waiting_bytes
    }
}

/// Generations are serial numbers.
#[inline]
fn older(a: u32, b: u32) -> bool {
    matches!(b.wrapping_sub(a), 1..0x8000_0000)
}
