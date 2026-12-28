//! The words one end's model lives in. Every change is journalled, so a frame is coded against a
//! state it leaves as it found it, and a state is taken back exactly.
#![expect(
    clippy::expect_used,
    clippy::indexing_slicing,
    reason = "places are constants below the arena's length or masked to a table within it, and a box of the length just allocated"
)]

/// One change: where, and the word it replaced.
pub(super) type Change = (u32, u32);

/// Words of an arena, a power of two so that a masked index is always one of them.
pub(super) const WORDS: usize = 1 << 18;
const MASK: usize = WORDS - 1;
/// Changes the journal has room for whenever [`Arena::reserve`] returns.
const ROOM: usize = 32;
/// Words of a line, which is journalled whole: a check and 15 slots, 16 bits each.
pub(super) const LINE: usize = 8;

#[derive(Clone)]
pub(super) struct Arena {
    words: Box<[u32; WORDS]>,
    /// What the open transaction replaced, oldest first, each word once: the first `changes`.
    log: Vec<Change>,
    changes: usize,
    /// Which words the open transaction has logged, a bit each.
    logged: Box<[u64; WORDS / 64]>,
    /// The lines the open transaction took, as they were: a line's first word is logged for all.
    lines: Vec<(u32, [u32; LINE])>,
}

/// What a kept transaction replaced.
#[derive(Clone, Debug, Default)]
pub(super) struct Undo {
    words: Vec<Change>,
    lines: Vec<(u32, [u32; LINE])>,
}

fn zeros<T: Copy + Default + std::fmt::Debug, const N: usize>() -> Box<[T; N]> {
    vec![T::default(); N]
        .into_boxed_slice()
        .try_into()
        .expect("as long as asked")
}

impl Arena {
    pub(super) fn new() -> Self {
        Self {
            words: zeros(),
            log: vec![(0, 0); ROOM],
            changes: 0,
            logged: zeros(),
            lines: Vec::new(),
        }
    }

    #[inline(always)]
    pub(super) fn get(&self, at: usize) -> u32 {
        self.words[at & MASK]
    }

    /// Make room for the changes of one decision.
    #[inline(always)]
    pub(super) fn reserve(&mut self) {
        if self.changes + ROOM > self.log.len() {
            self.grow();
        }
    }

    #[cold]
    fn grow(&mut self) {
        let len = (self.log.len() * 2).max(4096);
        self.log.resize(len, (0, 0));
    }

    #[inline(always)]
    pub(super) fn set(&mut self, at: usize, word: u32) {
        self.reserve();
        self.put(at, word);
    }

    /// [`Self::set`], within what was reserved.
    #[inline(always)]
    #[expect(clippy::cast_possible_truncation, reason = "an index is below 2^18")]
    pub(super) fn put(&mut self, at: usize, word: u32) {
        let at = at & MASK;
        let logged = &mut self.logged[at >> 6];
        let new = !(*logged >> (at & 63)) & 1;
        *logged |= 1 << (at & 63);
        self.log[self.changes] = (at as u32, self.words[at]);
        self.changes += new as usize;
        self.words[at] = word;
    }

    /// The line that starts at `at`.
    #[inline(always)]
    pub(super) fn line(&self, at: usize) -> &[u32; LINE] {
        let at = at & MASK & !(LINE - 1);
        self.words[at..at + LINE]
            .first_chunk()
            .expect("a whole line")
    }

    /// The line that starts at `at`, to change at will.
    #[inline(always)]
    pub(super) fn line_mut(&mut self, at: usize) -> &mut [u32; LINE] {
        let at = at & MASK & !(LINE - 1);
        self.words[at..at + LINE]
            .first_chunk_mut()
            .expect("a whole line")
    }

    /// Journal the line that starts at `at`, which [`Self::line_mut`] may then change.
    #[inline(always)]
    #[expect(clippy::cast_possible_truncation, reason = "an index is below 2^18")]
    pub(super) fn take(&mut self, at: usize) {
        let at = at & MASK & !(LINE - 1);
        let logged = &mut self.logged[at >> 6];
        if *logged >> (at & 63) & 1 == 0 {
            *logged |= 1 << (at & 63);
            self.lines.push((at as u32, *self.line(at)));
        }
    }

    /// Forget which words were logged, leaving the changes in place.
    fn close(&mut self) {
        for &(at, _) in &self.log[..self.changes] {
            self.logged[at as usize >> 6 & (WORDS / 64 - 1)] = 0;
        }
        for &(at, _) in &self.lines {
            self.logged[at as usize >> 6 & (WORDS / 64 - 1)] = 0;
        }
        self.changes = 0;
        self.lines.clear();
    }

    /// Keep what the transaction changed. `undo` receives what it replaced.
    pub(super) fn commit(&mut self, undo: &mut Undo) {
        undo.words.clear();
        undo.words.extend_from_slice(&self.log[..self.changes]);
        undo.lines.clone_from(&self.lines);
        self.close();
    }

    /// Take back what the transaction changed.
    pub(super) fn roll_back(&mut self) {
        for &(at, word) in &self.log[..self.changes] {
            self.words[at as usize & MASK] = word;
        }
        for at in 0..self.lines.len() {
            let (at, line) = self.lines[at];
            *self.line_mut(at as usize) = line;
        }
        self.close();
    }

    /// Take back a committed transaction, the newest still in place.
    pub(super) fn take_back(&mut self, undo: &Undo) {
        for &(at, word) in &undo.words {
            self.words[at as usize & MASK] = word;
        }
        for &(at, line) in &undo.lines {
            *self.line_mut(at as usize) = line;
        }
    }

    /// Every word as `fill` gives it, and no transaction open.
    pub(super) fn begin(&mut self, fill: impl FnOnce(&mut [u32; WORDS])) {
        self.close();
        fill(&mut self.words);
    }

    pub(super) fn bytes(&self) -> usize {
        WORDS * 4 + WORDS / 8 + self.log.capacity() * 8 + self.lines.capacity() * (4 + 4 * LINE)
    }
}

impl Undo {
    pub(super) fn bytes(&self) -> usize {
        self.words.capacity() * size_of::<Change>()
            + self.lines.capacity() * size_of::<(u32, [u32; LINE])>()
    }
}
