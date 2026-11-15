use std::{
    cmp::Ordering,
    collections::{BTreeMap, VecDeque},
    mem,
};

use bytes::{Buf, Bytes, BytesMut};

/// Helper to assemble unordered stream frames into an ordered stream
///
/// What it holds is bounded by the flow-control credit its frames spent, whatever their shape,
/// and each frame costs a bounded amount of work. No frame is refused.
///
/// Data that continues the stream joins a queue the reader takes from the front of. A frame
/// that is long and fills most of its packet is retained as received. Any other is copied onto
/// the queue's last block, so a run of short frames is read as one chunk and none holds a
/// packet for a few bytes. Data past a gap waits apart, in runs a map keeps disjoint so that
/// a byte sent twice is held once. A frame is retained or copied behind the run it follows as
/// it would be behind the queue, and a short one that follows none goes to [`Pages`]. When
/// the gap closes, what waited joins the queue.
///
/// Chunks are delivered in stream order, whether or not the reader asked for that.
#[derive(Debug, Default)]
pub(super) struct Assembler {
    /// Stream offset of the next byte the application reads
    bytes_read: u64,
    /// Stream offset the contiguous data ends at: `bytes_read` plus what `ready` holds
    frontier: u64,
    ready: Queue,
    /// Retained frames past a gap
    ahead: Ahead,
    /// Copied bytes past a gap
    pages: Pages,
}

impl Assembler {
    pub(super) fn new() -> Self {
        Self::default()
    }

    /// Reset to the initial state
    pub(super) fn reinit(&mut self) {
        let mut chunks = mem::take(&mut self.ready.chunks);
        chunks.clear();
        *self = Self::default();
        self.ready.chunks = chunks;
    }

    /// Get the next chunk, at most `max_length` bytes of it
    pub(super) fn read(&mut self, max_length: usize) -> Option<Chunk> {
        let offset = self.bytes_read;
        let bytes = self.ready.take(max_length)?;
        self.bytes_read += bytes.len() as u64;
        Some(Chunk::new(offset, bytes))
    }

    /// Hold the stream data of one frame, from a packet whose payload was `allocation_size`
    /// bytes
    pub(super) fn insert(&mut self, offset: u64, mut bytes: Bytes, allocation_size: usize) {
        debug_assert!(
            bytes.len() <= allocation_size,
            "allocation_size less than bytes.len(): {:?} < {:?}",
            allocation_size,
            bytes.len()
        );
        let end = offset + bytes.len() as u64;
        if end <= self.frontier || bytes.is_empty() {
            // Read already, or held already
            return;
        }
        if offset > self.frontier {
            self.hold_ahead(offset, bytes, allocation_size);
            return;
        }
        bytes.advance((self.frontier - offset) as usize);
        self.frontier = end;
        // With nothing queued, the frame is the one chunk a reader that keeps up takes before
        // the next arrives, and copying it would buy nothing.
        if retains(bytes.len(), allocation_size) || self.ready.is_empty() {
            self.ready.push(bytes);
        } else {
            self.ready.copy(&bytes);
        }
        if !(self.ahead.is_empty() && self.pages.0.is_empty()) {
            self.absorb();
        }
    }

    /// Hold a frame that starts past the contiguous data, less what `ahead` already covers
    fn hold_ahead(&mut self, offset: u64, bytes: Bytes, allocation_size: usize) {
        let end = offset + bytes.len() as u64;
        let mut at = offset;
        if let Some(run_end) = self.ahead.end_of_run_before(at) {
            at = at.max(run_end);
        }
        while at < end {
            let next = self.ahead.next_run(at, end);
            let until = next.map_or(end, |(start, _)| start);
            if at < until {
                let piece = bytes.slice((at - offset) as usize..(until - offset) as usize);
                // With nothing waiting, the frame is the later of a reordered pair, and the
                // earlier usually arrives before anything else does.
                let retained = retains(piece.len(), allocation_size)
                    || (self.ahead.is_empty() && self.pages.0.is_empty());
                if let Some(piece) = self.ahead.hold(at, piece, retained) {
                    self.pages.write(at, &piece);
                }
            }
            match next {
                Some((_, run_end)) => at = run_end,
                None => break,
            }
        }
    }

    /// Queue what waited past a gap, as far as the contiguous data now reaches it
    fn absorb(&mut self) {
        loop {
            if let Some((start, run)) = self.ahead.take_reached(self.frontier) {
                if run.end > self.frontier {
                    let mut offset = self.queue(start, run.first);
                    if let Some(mut rest) = run.rest {
                        rest.seal();
                        for chunk in rest.chunks {
                            offset = self.queue(offset, chunk);
                        }
                    }
                }
                continue;
            }
            let copied = self
                .pages
                .run(self.frontier, |bytes| self.ready.copy(bytes));
            if copied == 0 {
                break;
            }
            self.frontier += copied;
        }
        self.pages.release_before(self.frontier);
    }

    /// Queue the part of a chunk at `offset` that lies past the contiguous data, and return
    /// where the chunk ends
    fn queue(&mut self, offset: u64, mut chunk: Bytes) -> u64 {
        let end = offset + chunk.len() as u64;
        if end > self.frontier {
            chunk.advance((self.frontier - offset) as usize);
            self.frontier = end;
            self.ready.push(chunk);
        }
        end
    }

    /// Number of bytes consumed by the application
    pub(super) fn bytes_read(&self) -> u64 {
        self.bytes_read
    }

    /// Discard all buffered data
    pub(super) fn clear(&mut self) {
        self.ready.chunks.clear();
        self.ready.tail = BytesMut::new();
        self.ahead = Ahead::default();
        self.pages = Pages::default();
        self.frontier = self.bytes_read;
    }

    /// Bytes held for buffered data and its bookkeeping, taking each retained frame as its
    /// own length
    #[cfg(test)]
    fn footprint(&self) -> usize {
        let queues = || {
            let rest = self.ahead.runs().filter_map(|(_, run)| run.rest.as_deref());
            std::iter::once(&self.ready).chain(rest)
        };
        let frames = queues().flat_map(|queue| &queue.chunks);
        let frames = frames.chain(self.ahead.runs().map(|(_, run)| &run.first));
        let slots = queues().map(|queue| queue.chunks.len());
        let blocks = queues().map(|queue| queue.tail.capacity());
        frames.map(Bytes::len).sum::<usize>()
            + slots.sum::<usize>() * mem::size_of::<Bytes>()
            + blocks.sum::<usize>()
            + self.ahead.runs().count() * mem::size_of::<(u64, Run)>()
            + queues().skip(1).count() * mem::size_of::<Queue>()
            + self.pages.0.len() * (mem::size_of::<Page>() + mem::size_of::<(u64, Box<Page>)>())
    }
}

/// Frames past a gap, as runs none of which overlaps another
///
/// A lost or late packet leaves one run behind it, so the run nearest the contiguous data is
/// held apart from the map of the rest, and holding and queueing it reaches into no tree.
#[derive(Debug, Default)]
struct Ahead {
    /// The run that starts at the lowest offset, and that offset
    nearest: Option<(u64, Run)>,
    /// Every other run, by the offset it starts at
    beyond: BTreeMap<u64, Run>,
}

impl Ahead {
    fn is_empty(&self) -> bool {
        self.nearest.is_none()
    }

    /// Where the last run that starts at or before `offset` ends
    fn end_of_run_before(&self, offset: u64) -> Option<u64> {
        if let Some((_, run)) = self.beyond.range(..=offset).next_back() {
            return Some(run.end);
        }
        match &self.nearest {
            Some((start, run)) if *start <= offset => Some(run.end),
            _ => None,
        }
    }

    /// The first run that starts within `from..to`: where it starts and where it ends
    fn next_run(&self, from: u64, to: u64) -> Option<(u64, u64)> {
        match &self.nearest {
            Some((start, run)) if (from..to).contains(start) => Some((*start, run.end)),
            _ => {
                let run = self.beyond.range(from..to).next();
                run.map(|(&start, run)| (start, run.end))
            }
        }
    }

    /// Hold a piece no run covers: behind the run that ends where it starts, as received if
    /// `retained` and copied if not, or as a run of its own if `retained`. A piece that is
    /// neither comes back.
    fn hold(&mut self, offset: u64, piece: Bytes, retained: bool) -> Option<Bytes> {
        let before = match self.beyond.range_mut(..offset).next_back() {
            Some((_, run)) => Some(run),
            None => match &mut self.nearest {
                Some((start, run)) if *start < offset => Some(run),
                _ => None,
            },
        };
        if let Some(run) = before {
            if run.end == offset {
                if retained {
                    run.push(piece);
                } else {
                    run.copy(&piece);
                }
                return None;
            }
        }
        if !retained {
            return Some(piece);
        }
        let run = Run {
            end: offset + piece.len() as u64,
            first: piece,
            rest: None,
        };
        match &mut self.nearest {
            Some((start, _)) if *start < offset => {
                self.beyond.insert(offset, run);
            }
            nearest => {
                // The run it displaces is no longer the lowest
                if let Some((start, displaced)) = nearest.replace((offset, run)) {
                    self.beyond.insert(start, displaced);
                }
            }
        }
        None
    }

    /// Take the lowest run if it starts at or before `offset`
    fn take_reached(&mut self, offset: u64) -> Option<(u64, Run)> {
        if self.nearest.as_ref()?.0 > offset {
            return None;
        }
        let reached = self.nearest.take();
        if let Some(next) = self.beyond.pop_first() {
            self.nearest = Some(next);
            if self.beyond.is_empty() {
                // An emptied map would keep its node for as long as the stream lives
                self.beyond = BTreeMap::new();
            }
        }
        reached
    }

    /// Every run and the offset it starts at, lowest first
    #[cfg(test)]
    fn runs(&self) -> impl Iterator<Item = (u64, &Run)> {
        let nearest = self.nearest.iter().map(|(start, run)| (*start, run));
        nearest.chain(self.beyond.iter().map(|(&start, run)| (start, run)))
    }
}

/// Chunks past a gap, each starting where the one before it ends
///
/// Frames behind a lost packet arrive in order, so they extend one run and join the queue
/// together when the packet does. The run begins with a frame as received; a frame behind it
/// is kept as received or copied as it would be behind the contiguous data.
#[derive(Debug)]
struct Run {
    /// Stream offset the run ends at
    end: u64,
    first: Bytes,
    /// What follows `first`, once anything does: a reordered pair leaves a run of one frame
    rest: Option<Box<Queue>>,
}

impl Run {
    /// Add a frame as received
    fn push(&mut self, frame: Bytes) {
        self.end += frame.len() as u64;
        self.rest.get_or_insert_default().push(frame);
    }

    /// Add a copy of `bytes`
    fn copy(&mut self, bytes: &[u8]) {
        self.end += bytes.len() as u64;
        self.rest.get_or_insert_default().copy(bytes);
    }
}

/// Whether a frame of `len` stream bytes is kept as received rather than copied
///
/// Kept, it costs a chunk and holds the packet it arrived in, so it must be long enough to
/// outweigh the first and fill enough of the packet to outweigh the rest of it.
fn retains(len: usize, allocation_size: usize) -> bool {
    len >= MIN_RETAINED && len * 6 / 5 >= allocation_size
}

/// Chunks that each start where the one before ends, oldest first: the contiguous data a
/// reader has yet to take, or what a run holds behind its first frame
#[derive(Debug, Default)]
struct Queue {
    chunks: VecDeque<Bytes>,
    /// Copied bytes that follow `chunks`
    tail: BytesMut,
}

impl Queue {
    fn is_empty(&self) -> bool {
        self.chunks.is_empty() && self.tail.is_empty()
    }

    /// Queue a frame as received
    fn push(&mut self, bytes: Bytes) {
        self.seal();
        self.chunks.push_back(bytes);
    }

    /// Queue a copy of `bytes`, in the block the bytes before them were copied to if it has
    /// room
    fn copy(&mut self, bytes: &[u8]) {
        if self.tail.capacity() - self.tail.len() < bytes.len() {
            // Twice the block that filled, so a long run of short frames costs few of them
            let block = (2 * self.tail.len())
                .clamp(MIN_BLOCK, MAX_BLOCK)
                .max(bytes.len());
            self.seal();
            self.tail.reserve(block);
        }
        self.tail.extend_from_slice(bytes);
    }

    /// Turn the copied bytes into a chunk, for what follows not to be copied behind them
    fn seal(&mut self) {
        if !self.tail.is_empty() {
            self.chunks.push_back(self.tail.split().freeze());
        }
    }

    /// The oldest chunk, or its first `max_length` bytes
    fn take(&mut self, max_length: usize) -> Option<Bytes> {
        let bytes = match self.chunks.front_mut() {
            Some(chunk) if max_length < chunk.len() => chunk.split_to(max_length),
            Some(_) => self.chunks.pop_front()?,
            None if self.tail.is_empty() => return None,
            None => {
                let len = self.tail.len().min(max_length);
                self.tail.split_to(len).freeze()
            }
        };
        if self.is_empty() {
            // A drained stream keeps neither the rest of its block nor a long queue's slots
            if self.tail.capacity() != 0 {
                self.tail = BytesMut::new();
            }
            if self.chunks.capacity() > RETAINED_SLOTS {
                self.chunks.shrink_to(RETAINED_SLOTS);
            }
        }
        Some(bytes)
    }
}

/// Stream bytes held at the offsets they cover
///
/// A page spans `PAGE_SIZE` stream offsets. The first byte written into that span creates it
/// and the contiguous data passing its last held byte releases it, so a stream's pages number
/// at most its extent past the contiguous data in pages, plus one. Writing a byte that is
/// already held changes nothing.
#[derive(Debug, Default)]
struct Pages(BTreeMap<u64, Box<Page>>);

impl Pages {
    /// Hold `bytes` at `offset`
    fn write(&mut self, mut offset: u64, mut bytes: &[u8]) {
        while !bytes.is_empty() {
            let at = (offset % PAGE_SIZE as u64) as usize;
            let len = bytes.len().min(PAGE_SIZE - at);
            let page = self
                .0
                .entry(offset / PAGE_SIZE as u64)
                .or_insert_with(Page::empty);
            page.bytes[at..at + len].copy_from_slice(&bytes[..len]);
            page.hold(at, at + len);
            offset += len as u64;
            bytes = &bytes[len..];
        }
    }

    /// Hand the bytes held contiguously from `offset` to `copy`, a page's worth at a time, and
    /// return how many there were
    fn run(&self, offset: u64, mut copy: impl FnMut(&[u8])) -> u64 {
        let mut end = offset;
        while let Some(page) = self.0.get(&(end / PAGE_SIZE as u64)) {
            let at = (end % PAGE_SIZE as u64) as usize;
            let held = page.run(at);
            if held == 0 {
                break;
            }
            copy(&page.bytes[at..at + held]);
            end += held as u64;
            if at + held < PAGE_SIZE {
                break;
            }
        }
        end - offset
    }

    /// Release every page that holds nothing at or past `offset`
    fn release_before(&mut self, offset: u64) {
        while let Some(page) = self.0.first_entry() {
            let held = match page.key().cmp(&(offset / PAGE_SIZE as u64)) {
                Ordering::Less => false,
                Ordering::Equal => page
                    .get()
                    .next_held((offset % PAGE_SIZE as u64) as usize)
                    .is_some(),
                Ordering::Greater => true,
            };
            if held {
                break;
            }
            page.remove();
        }
        if self.0.is_empty() {
            // An emptied map would keep its node for as long as the stream lives
            self.0 = BTreeMap::new();
        }
    }
}

#[derive(Debug)]
struct Page {
    /// Which bytes are held, one bit each
    held: [u64; PAGE_SIZE / 64],
    bytes: [u8; PAGE_SIZE],
}

impl Page {
    fn empty() -> Box<Self> {
        Box::new(Self {
            held: [0; PAGE_SIZE / 64],
            bytes: [0; PAGE_SIZE],
        })
    }

    fn hold(&mut self, from: usize, to: usize) {
        let mut at = from;
        while at < to {
            let bit = at % 64;
            let len = (64 - bit).min(to - at);
            self.held[at / 64] |= (u64::MAX >> (64 - len)) << bit;
            at += len;
        }
    }

    /// How many bytes are held contiguously from `from`
    fn run(&self, from: usize) -> usize {
        let mut at = from;
        while at < PAGE_SIZE {
            let bit = at % 64;
            let held = (!(self.held[at / 64] >> bit)).trailing_zeros() as usize;
            at += held;
            if held < 64 - bit {
                break;
            }
        }
        at - from
    }

    /// The first held byte at or past `from`
    fn next_held(&self, from: usize) -> Option<usize> {
        let mut at = from;
        while at < PAGE_SIZE {
            let bit = at % 64;
            let word = self.held[at / 64] >> bit;
            if word != 0 {
                return Some(at + word.trailing_zeros() as usize);
            }
            at += 64 - bit;
        }
        None
    }
}

/// A chunk of data from the receive stream
#[derive(Debug, PartialEq, Eq)]
pub struct Chunk {
    /// The offset in the stream
    pub offset: u64,
    /// The contents of the chunk
    pub bytes: Bytes,
}

impl Chunk {
    fn new(offset: u64, bytes: Bytes) -> Self {
        Self { offset, bytes }
    }
}

/// Shortest frame retained as received rather than copied
///
/// A retained frame costs a chunk and holds its packet. From this length the stream data it
/// carries outweighs both; below it, a peer could spend one byte of credit for each.
const MIN_RETAINED: usize = 256;

/// Stream offsets one page of [`Pages`] spans
///
/// A page costs its size however little of it is held, so it is sized near the frames it
/// serves: a byte past a gap holds one page, and a run of short frames fills each it touches.
const PAGE_SIZE: usize = 256;

/// Smallest block copied bytes are queued in
const MIN_BLOCK: usize = 256;

/// Largest block copied bytes are queued in, unless one frame needs more
const MAX_BLOCK: usize = 4096;

/// Chunk slots a drained stream keeps for its next data
const RETAINED_SLOTS: usize = 32;

#[cfg(test)]
mod test {
    use super::*;
    use assert_matches::assert_matches;

    #[test]
    fn assemble_ordered() {
        let mut x = Assembler::new();
        assert_matches!(next(&mut x, 32), None);
        x.insert(0, Bytes::from_static(b"123"), 3);
        assert_matches!(next(&mut x, 1), Some(ref y) if &y[..] == b"1");
        assert_matches!(next(&mut x, 3), Some(ref y) if &y[..] == b"23");
        x.insert(3, Bytes::from_static(b"456"), 3);
        assert_matches!(next(&mut x, 32), Some(ref y) if &y[..] == b"456");
        x.insert(6, Bytes::from_static(b"789"), 3);
        x.insert(9, Bytes::from_static(b"10"), 2);
        assert_matches!(next(&mut x, 32), Some(ref y) if &y[..] == b"789");
        assert_matches!(next(&mut x, 32), Some(ref y) if &y[..] == b"10");
        assert_matches!(next(&mut x, 32), None);
    }

    #[test]
    fn assemble_out_of_order() {
        let mut x = Assembler::new();
        x.insert(3, Bytes::from_static(b"456"), 3);
        assert_matches!(next(&mut x, 32), None);
        x.insert(0, Bytes::from_static(b"123"), 3);
        assert_matches!(next(&mut x, 32), Some(ref y) if &y[..] == b"123");
        assert_matches!(next(&mut x, 32), Some(ref y) if &y[..] == b"456");
        assert_matches!(next(&mut x, 32), None);
    }

    #[test]
    fn assemble_duplicate() {
        let mut x = Assembler::new();
        x.insert(0, Bytes::from_static(b"123"), 3);
        x.insert(0, Bytes::from_static(b"123"), 3);
        assert_matches!(next(&mut x, 32), Some(ref y) if &y[..] == b"123");
        assert_matches!(next(&mut x, 32), None);
    }

    #[test]
    fn assemble_contained() {
        let mut x = Assembler::new();
        x.insert(0, Bytes::from_static(b"12345"), 5);
        x.insert(1, Bytes::from_static(b"234"), 3);
        assert_matches!(next(&mut x, 32), Some(ref y) if &y[..] == b"12345");
        assert_matches!(next(&mut x, 32), None);
    }

    #[test]
    fn assemble_contains() {
        let mut x = Assembler::new();
        x.insert(1, Bytes::from_static(b"234"), 3);
        x.insert(0, Bytes::from_static(b"12345"), 5);
        assert_matches!(next(&mut x, 32), Some(ref y) if &y[..] == b"12345");
        assert_matches!(next(&mut x, 32), None);
        assert_eq!(x.footprint(), 0);
    }

    #[test]
    fn assemble_overlapping() {
        let mut x = Assembler::new();
        x.insert(0, Bytes::from_static(b"123"), 3);
        x.insert(1, Bytes::from_static(b"234"), 3);
        assert_matches!(next(&mut x, 32), Some(ref y) if &y[..] == b"123");
        assert_matches!(next(&mut x, 32), Some(ref y) if &y[..] == b"4");
        assert_matches!(next(&mut x, 32), None);
    }

    #[test]
    fn assemble_overlapping_retained() {
        let mut x = Assembler::new();
        x.insert(0, stream(0, 300), 300);
        x.insert(100, stream(100, 300), 300);
        assert_eq!(x.read(usize::MAX), Some(Chunk::new(0, stream(0, 300))));
        assert_eq!(x.read(usize::MAX), Some(Chunk::new(300, stream(300, 100))));
        assert_eq!(x.read(usize::MAX), None);
    }

    #[test]
    fn assemble_complex() {
        let mut x = Assembler::new();
        x.insert(0, Bytes::from_static(b"1"), 1);
        x.insert(2, Bytes::from_static(b"3"), 1);
        x.insert(4, Bytes::from_static(b"5"), 1);
        x.insert(0, Bytes::from_static(b"123456"), 6);
        assert_matches!(next(&mut x, 32), Some(ref y) if &y[..] == b"1");
        assert_matches!(next(&mut x, 32), Some(ref y) if &y[..] == b"23456");
        assert_matches!(next(&mut x, 32), None);
        assert_eq!(x.footprint(), 0);
    }

    #[test]
    fn assemble_old() {
        let mut x = Assembler::new();
        x.insert(0, Bytes::from_static(b"1234"), 4);
        assert_matches!(next(&mut x, 32), Some(ref y) if &y[..] == b"1234");
        x.insert(0, Bytes::from_static(b"1234"), 4);
        assert_matches!(next(&mut x, 32), None);
    }

    #[test]
    fn a_gap_stops_the_reader_until_it_closes() {
        let mut x = Assembler::new();
        x.insert(0, Bytes::from_static(b"abc"), 4);
        x.insert(3, Bytes::from_static(b"def"), 4);
        x.insert(9, Bytes::from_static(b"jkl"), 4);
        x.insert(12, Bytes::from_static(b"mno"), 4);
        assert_eq!(
            x.read(usize::MAX),
            Some(Chunk::new(0, Bytes::from_static(b"abc")))
        );
        assert_eq!(
            x.read(usize::MAX),
            Some(Chunk::new(3, Bytes::from_static(b"def")))
        );
        assert_eq!(x.read(usize::MAX), None);
        x.insert(6, Bytes::from_static(b"ghi"), 4);
        assert_eq!(
            x.read(usize::MAX),
            Some(Chunk::new(6, Bytes::from_static(b"ghi")))
        );
        // The first frame past the gap waited as it arrived, the next was copied.
        assert_eq!(
            x.read(usize::MAX),
            Some(Chunk::new(9, Bytes::from_static(b"jkl")))
        );
        assert_eq!(
            x.read(usize::MAX),
            Some(Chunk::new(12, Bytes::from_static(b"mno")))
        );
        assert_eq!(x.read(usize::MAX), None);
        assert_eq!(x.footprint(), 0);
    }

    #[test]
    fn read_chunk_by_chunk_as_frames_overlap() {
        let mut x = Assembler::new();
        x.insert(3, Bytes::from_static(b"def"), 4);
        x.insert(0, Bytes::from_static(b"abc"), 4);
        x.insert(7, Bytes::from_static(b"hij"), 4);
        x.insert(11, Bytes::from_static(b"lmn"), 4);
        assert_matches!(x.read(usize::MAX), Some(ref y) if &y.bytes[..] == b"abc");
        assert_matches!(x.read(usize::MAX), Some(ref y) if &y.bytes[..] == b"def");
        x.insert(5, Bytes::from_static(b"fghijklmn"), 9);
        assert_matches!(x.read(usize::MAX), Some(ref y) if &y.bytes[..] == b"ghijklmn");
        x.insert(13, Bytes::from_static(b"nopq"), 4);
        assert_matches!(x.read(usize::MAX), Some(ref y) if &y.bytes[..] == b"opq");
        x.insert(15, Bytes::from_static(b"pqrs"), 4);
        assert_matches!(x.read(usize::MAX), Some(ref y) if &y.bytes[..] == b"rs");
        assert_matches!(x.read(usize::MAX), None);
        assert_eq!(x.footprint(), 0);
    }

    #[test]
    fn chunks_dedup() {
        let mut x = Assembler::new();
        x.insert(3, Bytes::from_static(b"def"), 3);
        assert_eq!(x.read(usize::MAX), None);
        x.insert(0, Bytes::from_static(b"a"), 1);
        x.insert(1, Bytes::from_static(b"bcdefghi"), 9);
        x.insert(0, Bytes::from_static(b"abcd"), 4);
        assert_eq!(
            x.read(usize::MAX),
            Some(Chunk::new(0, Bytes::from_static(b"a")))
        );
        assert_eq!(
            x.read(usize::MAX),
            Some(Chunk::new(1, Bytes::from_static(b"bcdefghi")))
        );
        assert_eq!(x.read(usize::MAX), None);
        x.insert(8, Bytes::from_static(b"ijkl"), 4);
        assert_eq!(
            x.read(usize::MAX),
            Some(Chunk::new(9, Bytes::from_static(b"jkl")))
        );
        assert_eq!(x.read(usize::MAX), None);
        x.insert(12, Bytes::from_static(b"mno"), 3);
        assert_eq!(
            x.read(usize::MAX),
            Some(Chunk::new(12, Bytes::from_static(b"mno")))
        );
        assert_eq!(x.read(usize::MAX), None);
        x.insert(2, Bytes::from_static(b"cde"), 3);
        assert_eq!(x.read(usize::MAX), None);
        assert_eq!(x.footprint(), 0);
    }

    #[test]
    fn ordered_eager_discard() {
        let mut x = Assembler::new();
        x.insert(0, Bytes::from_static(b"abc"), 3);
        assert_eq!(x.ready.chunks.len(), 1);
        assert_eq!(
            x.read(usize::MAX),
            Some(Chunk::new(0, Bytes::from_static(b"abc")))
        );
        x.insert(0, Bytes::from_static(b"ab"), 2);
        assert!(x.ready.is_empty());
        x.insert(2, Bytes::from_static(b"cd"), 2);
        assert_eq!(x.ready.chunks.front(), Some(&Bytes::from_static(b"d")));
        assert_eq!(x.frontier, 4);
    }

    #[test]
    fn short_frames_behind_a_chunk_are_read_as_one() {
        let mut x = Assembler::new();
        for offset in (0..4000).step_by(40) {
            x.insert(offset as u64, stream(offset, 40), 1200);
        }
        // The first found nothing queued and stayed as it arrived.
        assert_eq!(x.read(usize::MAX), Some(Chunk::new(0, stream(0, 40))));
        let mut read = 40;
        let mut chunks = 0;
        while let Some(chunk) = x.read(usize::MAX) {
            assert_eq!(
                chunk,
                Chunk::new(read as u64, stream(read, chunk.bytes.len()))
            );
            read += chunk.bytes.len();
            chunks += 1;
        }
        assert_eq!(read, 4000);
        assert!(chunks <= 5, "{chunks} chunks for 99 frames");
        assert_eq!(x.footprint(), 0);
    }

    #[test]
    fn a_frame_that_fills_little_of_its_packet_is_copied() {
        let mut x = Assembler::new();
        x.insert(0, stream(0, 300), 300);
        // Long enough to retain, but a quarter of what it would hold.
        x.insert(300, stream(300, 300), 1200);
        x.insert(600, stream(600, 300), 310);
        assert_eq!(x.ready.chunks.len(), 3);
        assert_eq!(x.ready.chunks[1].len(), 300);
        assert_eq!(x.read(usize::MAX), Some(Chunk::new(0, stream(0, 300))));
        assert_eq!(x.read(usize::MAX), Some(Chunk::new(300, stream(300, 300))));
        assert_eq!(x.read(usize::MAX), Some(Chunk::new(600, stream(600, 300))));
        assert_eq!(x.read(usize::MAX), None);
    }

    #[test]
    fn a_lossless_stream_of_short_frames_holds_about_its_bytes() {
        const FRAME_LEN: usize = 32;
        const FRAMES: usize = 4096;

        let mut x = Assembler::new();
        for frame in 0..FRAMES {
            let offset = frame * FRAME_LEN;
            x.insert(offset as u64, stream(offset, FRAME_LEN), 1200);
        }
        assert!(
            x.footprint() <= FRAMES * FRAME_LEN * 5 / 4,
            "{} bytes held for {} of stream",
            x.footprint(),
            FRAMES * FRAME_LEN
        );
    }

    #[test]
    fn gapped_short_frames_hold_pages() {
        let mut x = Assembler::new();
        // Withhold offset 0 so the reader can never drain anything.
        let mut offset = 1u64;
        for _ in 0..8192 {
            x.insert(offset, Bytes::from_static(b"gap"), 3);
            offset += 3 + 1; // 3 data bytes, 1 byte gap
        }
        // The first found nothing waiting and stayed as it arrived.
        assert!(x.ready.is_empty() && x.ahead.runs().count() == 1);
        assert!(
            x.pages.0.len() <= offset as usize / PAGE_SIZE + 1,
            "{} pages for {offset} bytes of credit",
            x.pages.0.len()
        );
        assert_eq!(x.read(usize::MAX), None);
        x.insert(0, Bytes::from_static(b"g"), 1);
        assert_eq!(
            x.read(usize::MAX),
            Some(Chunk::new(0, Bytes::from_static(b"g")))
        );
        assert_eq!(
            x.read(usize::MAX),
            Some(Chunk::new(1, Bytes::from_static(b"gap")))
        );
        assert_eq!(x.read(usize::MAX), None);
    }

    #[test]
    fn one_byte_fragments_cost_what_their_credit_covers() {
        // The connection window an unauthenticated peer has, spent a byte at every other
        // offset: the most separate fragments that credit can buy.
        const WINDOW: usize = 64 * 1024;
        let mut x = Assembler::new();
        for offset in (1..WINDOW as u64).step_by(2) {
            x.insert(offset, Bytes::from_static(b"x"), 1200);
        }
        let spent = x.footprint();
        assert!(
            spent <= WINDOW * 3 / 2,
            "{spent} bytes held for {WINDOW} bytes of credit"
        );
        // Sending them all again spends no credit and holds nothing more.
        for offset in (1..WINDOW as u64).step_by(2) {
            x.insert(offset, Bytes::from_static(b"x"), 1200);
        }
        assert_eq!(x.footprint(), spent);
    }

    #[test]
    fn gapped_retained_frames_are_all_held() {
        let mut x = Assembler::new();
        let frames = 8192;
        // Withhold offset 0, and a byte between every two frames.
        for i in (0..frames).rev() {
            let offset = 1 + i * (MIN_RETAINED + 1);
            x.insert(offset as u64, stream(offset, MIN_RETAINED), MIN_RETAINED);
        }
        assert_eq!(x.ahead.runs().count(), frames);
        for i in 0..frames {
            let gap = i * (MIN_RETAINED + 1);
            x.insert(gap as u64, stream(gap, 1), 1);
        }
        let mut read = 0;
        while let Some(chunk) = x.read(usize::MAX) {
            assert_eq!(
                chunk,
                Chunk::new(read as u64, stream(read, chunk.bytes.len()))
            );
            read += chunk.bytes.len();
        }
        assert_eq!(read, frames * (MIN_RETAINED + 1));
        assert_eq!(x.footprint(), 0);
    }

    #[test]
    fn a_retained_frame_sent_again_is_held_once() {
        let mut x = Assembler::new();
        x.insert(1, stream(1, MIN_RETAINED), MIN_RETAINED);
        let spent = x.footprint();
        for _ in 0..4096 {
            x.insert(1, stream(1, MIN_RETAINED), MIN_RETAINED);
        }
        assert_eq!((x.ahead.runs().count(), x.footprint()), (1, spent));
        // Each of these brings one byte the stream lacked.
        for shift in 1..=4096 {
            x.insert(
                1 + shift,
                stream(1 + shift as usize, MIN_RETAINED),
                MIN_RETAINED,
            );
        }
        assert!(x.ahead.runs().count() <= 4096 / MIN_RETAINED + 1);
        assert!(
            x.footprint() <= spent + 3 * 4096,
            "{} bytes held for 4096 more of stream",
            x.footprint()
        );
    }

    #[test]
    fn a_frame_spanning_held_frames_fills_only_the_gaps() {
        let mut x = Assembler::new();
        x.insert(1000, stream(1000, 300), 300);
        x.insert(2000, stream(2000, 300), 300);
        // What the first frame does not cover is most of this one's packet.
        x.insert(650, stream(650, 400), 400);
        let held = |x: &Assembler| -> Vec<(u64, usize)> {
            x.ahead
                .runs()
                .map(|(at, run)| (at, (run.end - at) as usize))
                .collect()
        };
        assert_eq!(held(&x), [(650, 350), (1000, 300), (2000, 300)]);
        assert_eq!(x.pages.0.len(), 0);
        // Before the first, between the two and after the second: none most of its packet,
        // so each is copied, behind the run it follows or to the pages.
        x.insert(500, stream(500, 2500), 2500);
        assert_eq!(held(&x), [(650, 350), (1000, 1000), (2000, 1000)]);
        assert_eq!(x.pages.0.len(), 2);
        x.insert(0, stream(0, 500), 500);
        let mut read = 0;
        while let Some(chunk) = x.read(700) {
            assert_eq!(
                chunk,
                Chunk::new(read as u64, stream(read, chunk.bytes.len()))
            );
            read += chunk.bytes.len();
        }
        assert_eq!(read, 3000);
    }

    #[test]
    fn short_frames_behind_a_lost_one_are_copied_once_into_its_run() {
        let mut x = Assembler::new();
        for frame in 1..=32 {
            x.insert(frame * 40, stream(frame as usize * 40, 40), 1200);
        }
        assert_eq!((x.ahead.runs().count(), x.pages.0.len()), (1, 0));
        x.insert(0, stream(0, 40), 1200);
        let mut read = 0;
        let mut chunks = 0;
        while let Some(chunk) = x.read(usize::MAX) {
            assert_eq!(
                chunk,
                Chunk::new(read as u64, stream(read, chunk.bytes.len()))
            );
            read += chunk.bytes.len();
            chunks += 1;
        }
        assert_eq!(read, 33 * 40);
        assert!(chunks <= 6, "{chunks} chunks for 33 frames");
        assert_eq!(x.footprint(), 0);
    }

    #[test]
    fn frames_behind_a_lost_one_wait_as_one_run() {
        let mut x = Assembler::new();
        for frame in 1..=32 {
            x.insert(frame * 1200, stream(frame as usize * 1200, 1200), 1200);
        }
        assert_eq!((x.ahead.runs().count(), x.pages.0.len()), (1, 0));
        assert_eq!(x.read(usize::MAX), None);
        // A retransmission that overlaps the first of them.
        x.insert(0, stream(0, 1300), 1300);
        for frame in 0..=32 {
            let (offset, len) = match frame {
                0 => (0, 1300),
                1 => (1300, 1100),
                _ => (frame * 1200, 1200),
            };
            assert_eq!(
                x.read(usize::MAX),
                Some(Chunk::new(offset as u64, stream(offset, len)))
            );
        }
        assert_eq!(x.read(usize::MAX), None);
        assert_eq!(x.footprint(), 0);
    }

    #[test]
    fn a_reordered_pair_of_short_frames_is_copied_nowhere() {
        let mut x = Assembler::new();
        let (first, second) = (stream(0, 40), stream(40, 40));
        x.insert(40, second.clone(), 1200);
        assert_eq!((x.ahead.runs().count(), x.pages.0.len()), (1, 0));
        x.insert(0, first.clone(), 1200);
        for sent in [first, second] {
            let read = x.read(usize::MAX).unwrap().bytes;
            assert_eq!(read.as_ptr(), sent.as_ptr());
        }
        assert_eq!(x.footprint(), 0);
    }

    #[test]
    fn data_passed_by_the_reader_is_released() {
        let mut x = Assembler::new();
        x.insert(10, stream(10, 4), 4);
        x.insert(600, stream(600, 4), 4);
        x.insert(100, stream(100, 300), 300);
        assert_eq!((x.ahead.runs().count(), x.pages.0.len()), (2, 1));
        x.insert(0, stream(0, 2 * PAGE_SIZE), 2 * PAGE_SIZE);
        assert_eq!((x.ahead.runs().count(), x.pages.0.len()), (0, 1));
        assert_eq!(
            x.read(usize::MAX),
            Some(Chunk::new(0, stream(0, 2 * PAGE_SIZE)))
        );
        assert_eq!(x.read(usize::MAX), None);
        x.insert(2 * PAGE_SIZE as u64, stream(2 * PAGE_SIZE, 88), 88);
        assert_eq!(
            x.read(usize::MAX),
            Some(Chunk::new(2 * PAGE_SIZE as u64, stream(2 * PAGE_SIZE, 88)))
        );
        assert_eq!(x.read(usize::MAX), Some(Chunk::new(600, stream(600, 4))));
        assert_eq!(x.footprint(), 0);
    }

    #[test]
    fn a_read_of_no_bytes_takes_nothing() {
        let mut x = Assembler::new();
        x.insert(0, stream(0, 10), 10);
        x.insert(10, stream(10, 10), 10);
        assert_eq!(x.read(0), Some(Chunk::new(0, Bytes::new())));
        assert_eq!(x.read(4), Some(Chunk::new(0, stream(0, 4))));
        assert_eq!(x.read(usize::MAX), Some(Chunk::new(4, stream(4, 6))));
        assert_eq!(x.read(0), Some(Chunk::new(10, Bytes::new())));
        assert_eq!(x.read(usize::MAX), Some(Chunk::new(10, stream(10, 10))));
        assert_eq!(x.read(0), None);
    }

    #[test]
    fn clear_and_reinit_drop_what_was_held() {
        let mut x = Assembler::new();
        x.insert(0, stream(0, 300), 300);
        x.insert(300, stream(300, 10), 10);
        x.insert(1000, stream(1000, 300), 300);
        x.insert(2000, stream(2000, 10), 10);
        assert_eq!(x.read(100), Some(Chunk::new(0, stream(0, 100))));
        x.clear();
        assert_eq!(
            (x.footprint(), x.bytes_read(), x.read(usize::MAX)),
            (0, 100, None)
        );
        x.reinit();
        assert_eq!(x.bytes_read(), 0);
        x.insert(0, stream(0, 10), 10);
        assert_eq!(x.read(usize::MAX), Some(Chunk::new(0, stream(0, 10))));
    }

    /// Frames of every shape against a map of which bytes arrived: the reader gets each byte
    /// once, in order, exactly as far as the stream is contiguous, and what the assembler
    /// holds stays within a multiple of the credit the frames spent.
    #[test]
    fn arbitrary_frames_assemble_like_a_byte_map() {
        const LEN: usize = 48 * 1024;
        for seed in 1..=32u64 {
            let mut rng = seed.wrapping_mul(0x9e37_79b9_7f4a_7c15);
            let mut next = |bound: usize| {
                rng ^= rng << 13;
                rng ^= rng >> 7;
                rng ^= rng << 17;
                (rng % bound as u64) as usize
            };
            let mut x = Assembler::new();
            let mut arrived = vec![false; LEN];
            let mut read = 0usize;
            let mut end = 0usize;
            for step in 0..6000 {
                let len = match next(4) {
                    0 => 1 + next(4),
                    1 => 1 + next(MIN_RETAINED - 1),
                    2 => MIN_RETAINED + next(64),
                    _ => MIN_RETAINED + next(1200),
                };
                // Mostly near the reader, so that streams close their gaps and advance.
                let offset = match next(8) {
                    0 => next(LEN),
                    1 => read.saturating_sub(next(600)),
                    _ => (read + next(4000)).min(LEN - 1),
                };
                let len = len.min(LEN - offset);
                // Alone in its packet, or sharing one.
                let allocation_size = len + [0, 0, next(40), next(1200)][next(4)];
                x.insert(offset as u64, stream(offset, len), allocation_size);
                arrived[offset..offset + len].fill(true);
                end = end.max(offset + len);

                let contiguous = arrived[read..]
                    .iter()
                    .position(|&byte| !byte)
                    .map_or(LEN, |gap| read + gap);
                assert_eq!(x.frontier, contiguous as u64, "seed {seed}");
                if step % 3 == 0 {
                    // Sometimes stop short of what is held, as a slow reader does.
                    let mut budget = if next(4) == 0 { next(3000) } else { usize::MAX };
                    while budget > 0 {
                        let Some(chunk) = x.read((1 + next(2000)).min(budget)) else {
                            assert_eq!(read, contiguous, "seed {seed}: stopped short");
                            break;
                        };
                        assert!(!chunk.bytes.is_empty());
                        assert_eq!(
                            chunk,
                            Chunk::new(read as u64, stream(read, chunk.bytes.len())),
                            "seed {seed}"
                        );
                        read += chunk.bytes.len();
                        budget -= chunk.bytes.len();
                    }
                    assert_eq!(x.bytes_read(), read as u64);
                }
                let credit = end - read;
                assert!(
                    x.footprint() <= 3 * credit + 4 * MAX_BLOCK,
                    "seed {seed}: {} bytes held for {credit} bytes of credit",
                    x.footprint()
                );
            }
            // Close every gap and read the stream out.
            let mut offset = read;
            while offset < LEN {
                let len = (LEN - offset).min(1 + next(1400));
                if arrived[offset..offset + len].iter().any(|&byte| !byte) {
                    x.insert(offset as u64, stream(offset, len), len);
                }
                offset += len;
            }
            while let Some(chunk) = x.read(1 + next(2000)) {
                assert_eq!(
                    chunk,
                    Chunk::new(read as u64, stream(read, chunk.bytes.len())),
                    "seed {seed}"
                );
                read += chunk.bytes.len();
            }
            assert_eq!(read, LEN, "seed {seed}: bytes lost");
            assert_eq!(x.footprint(), 0, "seed {seed}");
        }
    }

    /// `len` bytes of a stream whose every byte tells its offset apart from its neighbours'
    fn stream(offset: usize, len: usize) -> Bytes {
        (offset..offset + len)
            .map(|at| (at ^ (at >> 8) ^ (at >> 15)) as u8)
            .collect::<Vec<u8>>()
            .into()
    }

    fn next(x: &mut Assembler, size: usize) -> Option<Bytes> {
        x.read(size).map(|chunk| chunk.bytes)
    }
}
