//! One check over the settled rows of a screen, in place of a hash per row, and what a viewer
//! does with it.
//!
//! The daemon keeps the rows a viewer has confirmed and has not been sent since; it checks only
//! when a settled row is outside them. The viewer keeps the hash each confirmed row had, and
//! compares its own grid with that for as long as no frame writes the row. So a screen nothing
//! changes stays guarded and costs nothing on the wire.

use crate::MAX_TERMINAL_ROWS;

/// Words of a set of rows.
pub const ROW_WORDS: usize = MAX_TERMINAL_ROWS / 64;

/// A viewer compares its grid with what it confirmed after this many applied frames, or this
/// long: half the daemon's own interval, so that starting out of step with it never makes the
/// longest wait longer.
pub const RECHECK_FRAMES: usize = 5;
pub const RECHECK_MS: u64 = 500;

/// A set of rows.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Rows(pub [u64; ROW_WORDS]);

impl Rows {
    pub fn insert(&mut self, row: usize) {
        if let Some(word) = self.0.get_mut(row / 64) {
            *word |= 1 << (row % 64);
        }
    }

    pub fn remove(&mut self, row: usize) {
        if let Some(word) = self.0.get_mut(row / 64) {
            *word &= !(1 << (row % 64));
        }
    }

    pub fn contains(&self, row: usize) -> bool {
        self.0
            .get(row / 64)
            .is_some_and(|word| word >> (row % 64) & 1 == 1)
    }

    pub fn is_empty(&self) -> bool {
        self.0 == [0; ROW_WORDS]
    }

    /// The rows in it that are not in `other`.
    pub fn without(mut self, other: &Self) -> Self {
        for (word, other) in self.0.iter_mut().zip(other.0) {
            *word &= !other;
        }
        self
    }

    pub fn union(mut self, other: &Self) -> Self {
        for (word, other) in self.0.iter_mut().zip(other.0) {
            *word |= other;
        }
        self
    }
}

/// A 64-bit check over rows of the grid, as they stand once one frame has applied.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ScreenCheck {
    /// The rows it covers.
    pub rows: Rows,
    pub hash: u64,
}

impl ScreenCheck {
    /// The check over `rows` of a grid whose rows hash to `hashes`.
    pub fn of(rows: Rows, hashes: impl IntoIterator<Item = u64>) -> Self {
        let mut state = xxhash_rust::xxh3::Xxh3Default::new();
        for (row, hash) in hashes.into_iter().enumerate().take(MAX_TERMINAL_ROWS) {
            if rows.contains(row) {
                state.update(&hash.to_le_bytes());
            }
        }
        Self {
            rows,
            hash: state.digest(),
        }
    }

    /// Append the record a check takes when no display datagram is going out:
    /// `[generation:4][seq:4][hash:8]`, then the rows of `grid_rows` left out, one bit each,
    /// up to the last one.
    pub fn write_record(&self, generation: u32, seq: u32, grid_rows: usize, out: &mut Vec<u8>) {
        out.extend_from_slice(&generation.to_be_bytes());
        out.extend_from_slice(&seq.to_be_bytes());
        out.extend_from_slice(&self.hash.to_be_bytes());
        let mut left_out = [0u8; MAX_TERMINAL_ROWS / 8];
        for row in (0..grid_rows.min(MAX_TERMINAL_ROWS)).filter(|&row| !self.rows.contains(row)) {
            if let Some(byte) = left_out.get_mut(row / 8) {
                *byte |= 1 << (row % 8);
            }
        }
        let len = left_out
            .iter()
            .rposition(|&byte| byte != 0)
            .map_or(0, |last| last + 1);
        out.extend_from_slice(left_out.get(..len).unwrap_or(&[]));
    }

    /// Read [`Self::write_record`]. Rows past the grid's last count as covered, and stand for
    /// nothing: the browser may read this before the grid it is about exists.
    pub fn read_record(body: &[u8]) -> Option<(u32, u32, Self)> {
        let (generation, rest) = body.split_first_chunk::<4>()?;
        let (seq, rest) = rest.split_first_chunk::<4>()?;
        let (hash, left_out) = rest.split_first_chunk::<8>()?;
        if left_out.len() > MAX_TERMINAL_ROWS / 8 {
            return None;
        }
        let mut rows = Rows::default();
        for row in 0..MAX_TERMINAL_ROWS {
            if left_out
                .get(row / 8)
                .is_none_or(|byte| byte >> (row % 8) & 1 == 0)
            {
                rows.insert(row);
            }
        }
        let hash = u64::from_be_bytes(*hash);
        Some((
            u32::from_be_bytes(*generation),
            u32::from_be_bytes(*seq),
            Self { rows, hash },
        ))
    }
}

/// A row and the hash the viewer has for it: what it answers a check that failed with.
pub type RowHash = (u16, u64);

/// The viewer's side.
#[derive(Default)]
pub struct Checker {
    /// The newest check, until its frame has applied.
    waiting: Option<(u32, u32, ScreenCheck)>,
    /// Per row, the hash the last check that covered it confirmed, and that check's frame.
    confirmed: Vec<Option<(u64, u32)>>,
}

impl Checker {
    /// A new lineage or grid: nothing held is about it.
    pub fn reset(&mut self) {
        self.waiting = None;
        self.confirmed.clear();
    }

    /// A snapshot replaced the grid: what was confirmed is gone, and a check of the new grid
    /// that overtook it still waits.
    pub fn rooted(&mut self) {
        self.confirmed.clear();
    }

    /// `check` describes the grid of `generation` once frame `seq` has applied. The newest
    /// stands for any before it: the daemon covers in it every row it still has a doubt about,
    /// and takes only the newest it sent for confirmed. Two at one frame differ in how many
    /// rows had settled.
    pub fn offer(&mut self, generation: u32, seq: u32, check: ScreenCheck) {
        let superseded = self.waiting.is_some_and(|(of, at, held)| {
            newer(of, generation)
                || of == generation
                    && (newer(at, seq) || at == seq && check.rows.without(&held.rows).is_empty())
        });
        if !superseded {
            self.waiting = Some((generation, seq, check));
        }
    }

    /// The frame the waiting check is about: its generation and sequence.
    pub fn waiting(&self) -> Option<(u32, u32)> {
        self.waiting.map(|(generation, seq, _)| (generation, seq))
    }

    /// Whether any row has a hash to be compared with.
    pub fn guards(&self) -> bool {
        self.confirmed.iter().any(Option::is_some)
    }

    /// Compare a waiting check once its frame has applied, given the newest frame applied of
    /// the grid's generation, and each row's hash and the frame that wrote it. A failed one
    /// gives the hashes of the rows it covered, for the daemon to find those that differ.
    ///
    /// A check that covers a row a later frame has written cannot be judged. The daemon sent
    /// that frame after the check and knows the row is no longer covered, but not that the
    /// frames changed places on the way and left the other rows unjudged: no hashes at all say
    /// so.
    pub fn settle(
        &mut self,
        generation: u32,
        applied: u32,
        hashes: &[u64],
        version: impl Fn(u16) -> u32,
    ) -> Option<Vec<RowHash>> {
        let (of, seq, check) = self.waiting?;
        if of != generation {
            if newer(generation, of) {
                self.waiting = None;
            }
            return None;
        }
        if newer(seq, applied) {
            return None;
        }
        self.waiting = None;
        let covered = || {
            (0..)
                .zip(hashes.iter().copied())
                .filter(|&(row, _)| check.rows.contains(usize::from(row)))
        };
        if covered().any(|(row, _)| newer(version(row), seq)) {
            return Some(Vec::new());
        }
        if ScreenCheck::of(check.rows, hashes.iter().copied()).hash != check.hash {
            return Some(covered().collect());
        }
        self.confirmed.resize(hashes.len(), None);
        for (row, hash) in covered() {
            if let Some(slot) = self.confirmed.get_mut(usize::from(row)) {
                *slot = Some((hash, seq));
            }
        }
        None
    }

    /// Compare the grid with what was confirmed, for every row no later frame has written since.
    /// An earlier one that arrives late must not change it. The rows that differ are given once.
    pub fn recheck(
        &mut self,
        hashes: &[u64],
        version: impl Fn(u16) -> u32,
    ) -> Option<Vec<RowHash>> {
        let mut differ = Vec::new();
        for ((row, slot), &hash) in (0u16..).zip(&mut self.confirmed).zip(hashes) {
            let Some((confirmed, at)) = *slot else {
                continue;
            };
            if newer(version(row), at) {
                *slot = None;
            } else if hash != confirmed {
                *slot = None;
                differ.push((row, hash));
            }
        }
        (!differ.is_empty()).then_some(differ)
    }
}

fn newer(a: u32, b: u32) -> bool {
    a != b && a.wrapping_sub(b) < 0x8000_0000
}

#[cfg(test)]
#[path = "check_tests.rs"]
mod tests;
